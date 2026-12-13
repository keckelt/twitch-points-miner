import { useMemo, useState } from "react";
import { Badge, Button, Card, Group, SegmentedControl, Select, Stack, Text } from "@mantine/core";

import { useAppState, useTimeline } from "../../api/queries";
import { daysAgo, parseNaiveLocal, toRfc3339 } from "../../api/time";
import type { AnalyticsPrediction, TimelineResult } from "../../api/types";
import { EmptyState, ErrorState, LoadingState } from "../../components/States";
import { PointsDelta } from "../../components/StatusIndicators";
import { formatDateTime, formatPercent, formatPoints } from "../../lib/format";

type Range = "7" | "30" | "90" | "180";
type Result = "won" | "lost" | "refunded" | "open" | "nobet";

/**
 * The timeline query must start before the visible range: `difference` is a LAG
 * computed inside the requested window, so the first visible row only has a
 * delta if its predecessor was fetched too.
 */
const CONTEXT_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 30;

interface HistoryEntry {
  key: string;
  channelId: number;
  prediction: AnalyticsPrediction;
  createdAt: Date;
  result: Result;
  /** Net points change of the rows that belong to this prediction. */
  net: number | null;
}

const RESULT_BADGE: Record<Result, { label: string; color: string }> = {
  won: { label: "Won", color: "teal" },
  lost: { label: "Lost", color: "red" },
  refunded: { label: "Refunded", color: "gray" },
  open: { label: "Open", color: "yellow" },
  nobet: { label: "No bet", color: "gray" },
};

function resultOf(prediction: AnalyticsPrediction): Result {
  if (prediction.placed_bet === "None") return "nobet";
  if (prediction.winning_outcome_id == null) {
    return prediction.closed_at ? "refunded" : "open";
  }
  return prediction.placed_bet.Some.outcome_id === prediction.winning_outcome_id ? "won" : "lost";
}

/**
 * One prediction can own several point rows (the bet and the payout), so group
 * the timeline rows by prediction and sum their deltas.
 */
function buildEntries(rows: TimelineResult[], since: Date): HistoryEntry[] {
  const byKey = new Map<string, HistoryEntry>();
  for (const row of rows) {
    const prediction = row.prediction;
    if (!prediction) continue;

    const key = `${row.point.channel_id}:${prediction.prediction_id}`;
    const existing = byKey.get(key);
    if (existing) {
      if (row.difference != null) existing.net = (existing.net ?? 0) + row.difference;
      continue;
    }
    byKey.set(key, {
      key,
      channelId: row.point.channel_id,
      prediction,
      createdAt: parseNaiveLocal(prediction.created_at),
      result: resultOf(prediction),
      net: row.difference,
    });
  }
  return [...byKey.values()]
    .filter((entry) => entry.createdAt >= since)
    .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

function HistoryItem({ entry, name }: { entry: HistoryEntry; name: string }) {
  const { prediction, result } = entry;
  const badge = RESULT_BADGE[result];
  const totalPoints = prediction.outcomes.reduce((sum, o) => sum + o.total_points, 0);
  const titleOf = (id: string) => prediction.outcomes.find((o) => o.id === id)?.title ?? id;
  const shareOf = (id: string) => {
    const outcome = prediction.outcomes.find((o) => o.id === id);
    return outcome && totalPoints > 0
      ? formatPercent((outcome.total_points / totalPoints) * 100)
      : null;
  };

  const bet = prediction.placed_bet === "None" ? null : prediction.placed_bet.Some;
  const winner = prediction.winning_outcome_id;

  return (
    <Card withBorder padding="sm">
      <Stack gap={4}>
        <Group justify="space-between" wrap="nowrap" align="flex-start">
          <Stack gap={0} style={{ minWidth: 0 }}>
            <Text size="xs" c="dimmed">
              {name} &middot; {formatDateTime(entry.createdAt)}
            </Text>
            <Text fw={600} size="sm">
              {prediction.title}
            </Text>
          </Stack>
          <Badge color={badge.color} variant="light" style={{ flexShrink: 0 }}>
            {badge.label}
          </Badge>
        </Group>

        {bet && (
          <Text size="sm">
            Bet <b className="tpm-num">{formatPoints(bet.points)}</b> on {titleOf(bet.outcome_id)}
            {shareOf(bet.outcome_id) ? ` (${shareOf(bet.outcome_id)} of the pool)` : ""}
          </Text>
        )}
        {winner && (
          <Text size="sm" c="dimmed">
            Winner: {titleOf(winner)}
          </Text>
        )}
        {entry.net != null && result !== "nobet" && (
          <Group gap={6}>
            <Text size="sm" c="dimmed">
              Net
            </Text>
            <PointsDelta value={entry.net} />
          </Group>
        )}
      </Stack>
    </Card>
  );
}

/** Past predictions the miner bet on, read from the analytics timeline. */
export function PredictionHistory() {
  const appState = useAppState();
  const [range, setRange] = useState<Range>("30");
  const [channel, setChannel] = useState<string>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);

  const channels = useMemo(
    () =>
      Object.entries(appState.data?.streamers ?? {})
        .map(([id, s]) => ({ id: Number(id), name: s.info.channelName }))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    [appState.data],
  );
  const names = useMemo(() => new Map(channels.map((c) => [c.id, c.name])), [channels]);

  const { since, request } = useMemo(() => {
    const start = daysAgo(Number(range));
    return {
      since: start,
      request: {
        from: toRfc3339(new Date(start.getTime() - CONTEXT_MS)),
        to: toRfc3339(new Date()),
        channels: channel === "all" ? channels.map((c) => c.id) : [Number(channel)],
      },
    };
  }, [range, channel, channels]);

  const timeline = useTimeline(request);
  const entries = useMemo(() => buildEntries(timeline.data ?? [], since), [timeline.data, since]);

  const summary = useMemo(() => {
    const bets = entries.filter((e) => e.result !== "nobet");
    return {
      won: bets.filter((e) => e.result === "won").length,
      lost: bets.filter((e) => e.result === "lost").length,
      net: bets.reduce((sum, e) => sum + (e.net ?? 0), 0),
    };
  }, [entries]);

  if (appState.error) return <ErrorState error={appState.error} title="Could not load channels" />;

  return (
    <Stack gap="md">
      <Group gap="sm" wrap="wrap" align="flex-end">
        <Select
          label="Streamer"
          data={[
            { value: "all", label: "All streamers" },
            ...channels.map((c) => ({ value: String(c.id), label: c.name })),
          ]}
          value={channel}
          onChange={(value) => {
            setChannel(value ?? "all");
            setLimit(PAGE_SIZE);
          }}
          allowDeselect={false}
          searchable
        />
        <SegmentedControl
          size="xs"
          value={range}
          onChange={(value) => {
            setRange(value as Range);
            setLimit(PAGE_SIZE);
          }}
          data={[
            { label: "7d", value: "7" },
            { label: "30d", value: "30" },
            { label: "90d", value: "90" },
            { label: "180d", value: "180" },
          ]}
        />
      </Group>

      {timeline.error ? (
        <ErrorState error={timeline.error} title="Could not load prediction history" />
      ) : timeline.isLoading ? (
        <LoadingState height={240} />
      ) : entries.length === 0 ? (
        <EmptyState message="No predictions with a bet in this range." />
      ) : (
        <>
          <Group gap="md">
            <Text size="sm">
              {summary.won} won &middot; {summary.lost} lost
            </Text>
            <Group gap={6}>
              <Text size="sm" c="dimmed">
                Net
              </Text>
              <PointsDelta value={summary.net} />
            </Group>
          </Group>

          {entries.slice(0, limit).map((entry) => (
            <HistoryItem
              key={entry.key}
              entry={entry}
              name={names.get(entry.channelId) ?? String(entry.channelId)}
            />
          ))}

          {entries.length > limit && (
            <Button variant="default" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
              Show more ({entries.length - limit} left)
            </Button>
          )}
        </>
      )}
    </Stack>
  );
}
