"use client";

import * as React from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { RefreshCwIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig,
} from "@/components/ui/chart";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { adminErrorMessage, getUsageRanking } from "@/lib/admin-api";
import type { UsageRankingReport, UsageRankingRow } from "@/src/shared/types/entities";

type Metric = "costUsd" | "weighted" | "total" | "requests";
type Dimension = "byApiKey" | "byCredential" | "byModel";

const METRIC_LABELS: Record<Metric, string> = { costUsd: "折算金额", weighted: "加权消耗", total: "Token", requests: "请求数" };
const DIMENSION_LABELS: Record<Dimension, string> = { byApiKey: "按密钥", byCredential: "按凭据", byModel: "按模型" };
const CLASSES = [
  { key: "input", label: "Input", color: "var(--color-sky-500)" },
  { key: "cacheRead", label: "Cache read", color: "var(--color-emerald-500)" },
  { key: "cacheWrite", label: "Cache write", color: "var(--color-amber-500)" },
  { key: "output", label: "Output", color: "var(--color-violet-500)" },
] as const;

// Hourly usage and a consumption leaderboard for one local day or the seven
// local days ending on it, in the browser's time zone.
export function UsageRankingCard({ timeZone, today }: { timeZone: string; today: string }) {
  const [selected, setDate] = React.useState<string | null>(null);
  const date = selected && selected < today ? selected : today;
  const [days, setDays] = React.useState<1 | 7>(1);
  const [metric, setMetric] = React.useState<Metric>("costUsd");
  const [dimension, setDimension] = React.useState<Dimension>("byApiKey");
  const [report, setReport] = React.useState<UsageRankingReport | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [reloads, setReloads] = React.useState(0);
  // The request each result answers; loading until it matches the current one.
  const requestKey = `${timeZone}|${date}|${days}|${reloads}`;
  const [loadedKey, setLoadedKey] = React.useState<string | null>(null);
  const loading = loadedKey !== requestKey;

  React.useEffect(() => {
    let current = true;
    getUsageRanking({ date, days, timeZone }).then(
      (value) => {
        if (!current) return;
        setReport(value);
        setError(null);
        setLoadedKey(requestKey);
      },
      (failure) => {
        if (!current) return;
        setError(adminErrorMessage(failure));
        setLoadedKey(requestKey);
      },
    );
    return () => {
      current = false;
    };
  }, [date, days, timeZone, requestKey]);
  const load = () => setReloads((count) => count + 1);

  const rangeLabel = days === 1
    ? date === today ? "今日" : date
    : `${shiftDate(date, -6)} 至 ${date}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle>分时用量与消耗排行</CardTitle>
        <CardDescription>
          {rangeLabel} · {timeZone} · {metric === "weighted"
            ? "加权比例：新输入 1，缓存读 0.1，缓存写 1.25，输出 5。"
            : "按模型标准 API 单价估算美元费用，含长上下文费率。Claude 缓存写入按 5 分钟和 1 小时分别计价。"}
        </CardDescription>
        <CardAction>
          <Button size="icon-sm" variant="ghost" aria-label="刷新排行" disabled={loading} onClick={() => void load()}>
            {loading ? <Spinner /> : <RefreshCwIcon />}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup variant="outline" size="sm" spacing={0} value={[days === 7 ? "7" : "1"]}
            onValueChange={(values) => values[0] && setDays(values[0] === "7" ? 7 : 1)}>
            <ToggleGroupItem value="1">单日</ToggleGroupItem>
            <ToggleGroupItem value="7">近 7 天</ToggleGroupItem>
          </ToggleGroup>
          <Input type="date" aria-label={days === 7 ? "结束日期" : "日期"} className="h-7 w-38 text-sm"
            value={date} max={today} min={report?.availableSince ?? undefined}
            onChange={(event) => setDate(event.target.value === today ? null : event.target.value)} />
          <Button size="sm" variant="ghost" disabled={date === today} onClick={() => setDate(null)}>今日</Button>
          <div className="ml-auto">
            <ToggleGroup variant="outline" size="sm" spacing={0} value={[metric]}
              onValueChange={(values) => values[0] && setMetric(values[0] as Metric)}>
              {(Object.keys(METRIC_LABELS) as Metric[]).map((item) => (
                <ToggleGroupItem key={item} value={item}>{METRIC_LABELS[item]}</ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        </div>

        {loading ? (
          <Skeleton className="h-72 rounded-xl" />
        ) : error ? <div className="text-sm text-destructive">{error}</div> : report && (
          <>
            <Summary report={report} />
            <HourlyChart report={report} metric={metric} days={days} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToggleGroup variant="outline" size="sm" spacing={0} value={[dimension]}
                onValueChange={(values) => values[0] && setDimension(values[0] as Dimension)}>
                {(Object.keys(DIMENSION_LABELS) as Dimension[]).map((item) => (
                  <ToggleGroupItem key={item} value={item}>{DIMENSION_LABELS[item]}</ToggleGroupItem>
                ))}
              </ToggleGroup>
              {report.availableSince && (
                <span className="text-xs text-muted-foreground">日志最早保留到 {report.availableSince}</span>
              )}
            </div>
            <RankingTable rows={report[dimension]} metric={metric} total={report.totals} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Summary({ report }: { report: UsageRankingReport }) {
  const { totals } = report;
  const missing = report.byModel.filter(row => row.missingPrice).map(row => row.label);
  const items = [
    ["折算金额 (USD)", formatCost(totals), missing.length ? "仅合计已知价格" : "标准 API 估算"],
    ["请求", formatNumber(totals.requests), totals.errors ? `${formatNumber(totals.errors)} 个错误` : "无错误"],
    ["Token", formatTokens(totals.total), `输出 ${formatTokens(totals.output)}`],
    ["加权消耗", formatTokens(totals.weighted), "按 input 计的等价 token"],
    ["缓存读", formatTokens(totals.cacheRead), `写 ${formatTokens(totals.cacheWrite)} · 新输入 ${formatTokens(totals.input)}`],
  ];
  return (
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
      {items.map(([label, value, hint]) => (
        <div key={label} className="rounded-lg border bg-muted/30 px-3 py-2">
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="text-lg font-semibold tabular-nums">{value}</div>
          <div className="truncate text-[11px] text-muted-foreground">{hint}</div>
        </div>
      ))}
      {missing.length > 0 && (
        <p className="col-span-full text-xs break-all text-amber-700 dark:text-amber-400">
          缺价部分未计入金额和占比：{missing.join("、")}
        </p>
      )}
      {totals.cacheTtlUnknown && (
        <p className="col-span-full text-xs text-muted-foreground">
          部分 Claude 缓存写入记录于区分 TTL 之前，按 5 分钟价估算；若实为 1 小时写入，实际费用更高。
        </p>
      )}
    </div>
  );
}

function HourlyChart({ report, metric, days }: { report: UsageRankingReport; metric: Metric; days: 1 | 7 }) {
  const { priceWeights: weights } = report;
  const data = report.hours.map((hour, i, hours) => ({
    hour: `${hour.hour} ${hour.offset}`,
    tick: `${hour.hour.slice(11)}时${hours[i - 1]?.hour === hour.hour ? "②" : hours[i + 1]?.hour === hour.hour ? "①" : ""}`,
    requests: hour.requests,
    costUsd: hour.costUsd,
    missingPrice: hour.missingPrice,
    // Stack by token class; weighted stacks each class at its price.
    ...Object.fromEntries(CLASSES.map(({ key }) => [key,
      metric === "weighted" ? Math.round(hour[key] * weights[key]) : hour[key]])),
  }));
  const single = metric === "requests" || metric === "costUsd";
  const config: ChartConfig = single
    ? { [metric]: { label: METRIC_LABELS[metric], color: "var(--color-sky-500)" } }
    : Object.fromEntries(CLASSES.map(({ key, label, color }) => [key, { label, color }]));
  return (
    <ChartContainer config={config} className="aspect-auto h-64 w-full">
      <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="hour" tickLine={false} axisLine={false} minTickGap={8}
          ticks={days === 7 ? data.filter((row, i) => row.hour.slice(0, 10) !== data[i - 1]?.hour.slice(0, 10)).map((row) => row.hour) : undefined}
          tickFormatter={(value: string) => days === 7 ? value.slice(5, 10) : data.find((row) => row.hour === value)?.tick ?? ""} />
        <YAxis width={metric === "costUsd" ? 64 : 44} tickLine={false} axisLine={false}
          tickFormatter={(value: number) => metric === "costUsd" ? `$${Number(value.toPrecision(4))}` : metric === "requests" ? formatNumber(value) : formatTokens(value)} />
        <ChartTooltip cursor={{ fillOpacity: 0.4 }}
          content={<ChartTooltipContent labelFormatter={(_, payload) => hourLabel(String(payload?.[0]?.payload?.hour ?? ""))}
            formatter={metric === "costUsd" ? (_, __, item) => `折算金额 ${formatCost(item.payload)}` : undefined} />} />
        {!single && <ChartLegend content={<ChartLegendContent />} />}
        {single ? (
          <Bar dataKey={metric} fill={`var(--color-${metric})`} radius={2} isAnimationActive={false} />
        ) : (
          CLASSES.map(({ key }) => (
            <Bar key={key} dataKey={key} stackId="tokens" fill={`var(--color-${key})`} isAnimationActive={false} />
          ))
        )}
      </BarChart>
    </ChartContainer>
  );
}

function RankingTable({ rows, metric, total }: {
  rows: UsageRankingRow[]; metric: Metric; total: UsageRankingReport["totals"];
}) {
  const sorted = rows.filter(row => row[metric] > 0 || (metric === "costUsd" && row.missingPrice))
    .sort((a, b) => b[metric] - a[metric] || b.weighted - a.weighted);
  if (!sorted.length) {
    return <div className="py-8 text-center text-sm text-muted-foreground">{rows.length ? "这段时间没有消耗" : "这段时间没有请求"}</div>;
  }
  const max = sorted[0][metric] || 1;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-8">#</TableHead>
          <TableHead>名称</TableHead>
          <TableHead className="text-right">折算金额 (USD)</TableHead>
          <TableHead className="text-right">请求</TableHead>
          <TableHead className="text-right">新输入</TableHead>
          <TableHead className="text-right">缓存读</TableHead>
          <TableHead className="text-right">缓存写</TableHead>
          <TableHead className="text-right">输出</TableHead>
          <TableHead className="text-right">Token</TableHead>
          <TableHead className="text-right">加权</TableHead>
          <TableHead>模型分布（加权）</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {sorted.map((row, index) => (
          <TableRow key={row.key || `empty-${index}`}>
            <TableCell className="text-muted-foreground tabular-nums">{row[metric] ? index + 1 : "—"}</TableCell>
            <TableCell className="max-w-56">
              <div className="truncate font-medium" title={row.label}>{row.label}</div>
              {row[metric] > 0 && <div className="mt-1 flex items-center gap-2">
                <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                  <div className="h-full bg-primary" style={{ width: `${(row[metric] / max) * 100}%` }} />
                </div>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {formatShare(row[metric], total[metric])}
                </span>
              </div>}
            </TableCell>
            <TableCell className="text-right font-semibold tabular-nums">{formatCost(row)}</TableCell>
            <TableCell className="text-right tabular-nums">
              {formatNumber(row.requests)}
              {row.errors > 0 && <div className="text-[11px] text-destructive">{formatNumber(row.errors)} 错误</div>}
            </TableCell>
            <TableCell className="text-right tabular-nums">{formatTokens(row.input)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatTokens(row.cacheRead)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatTokens(row.cacheWrite)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatTokens(row.output)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatTokens(row.total)}</TableCell>
            <TableCell className="text-right font-medium tabular-nums">{formatTokens(row.weighted)}</TableCell>
            <TableCell className="max-w-72">
              <div className="flex flex-wrap gap-1">
                {row.models.map((model) => (
                  <Badge key={model.model} variant="outline" className="h-5 px-1.5 text-[11px] font-normal" title={model.model}>
                    <span className="max-w-32 truncate">{model.model}</span>
                    <span className="text-muted-foreground tabular-nums">{formatShare(model.weighted, row.weighted)}</span>
                  </Badge>
                ))}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function formatCost({ costUsd, missingPrice }: { costUsd: number; missingPrice: boolean }) {
  if (!costUsd && missingPrice) return "缺价";
  const value = costUsd > 0 && costUsd < 0.01 ? "<$0.01" : `$${costUsd.toFixed(2)}`;
  return missingPrice ? `${value}（部分缺价）` : value;
}

function shiftDate(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function hourLabel(hour: string) {
  return hour ? `${hour.slice(5, 10)} ${hour.slice(11, 13)}时 · ${hour.slice(14)}` : "";
}

function formatShare(value: number, total: number) {
  return total > 0 ? `${((value / total) * 100).toFixed(value / total >= 0.1 ? 0 : 1)}%` : "-";
}

function formatNumber(value: number) {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(value);
}

function formatTokens(value: number) {
  const abs = Math.abs(value);
  const [scale, suffix] = abs >= 1e9 ? [1e9, "B"] : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "K"] : [1, ""];
  const scaled = value / scale;
  return `${Number(scaled.toFixed(Math.abs(scaled) >= 100 || !suffix ? 0 : Math.abs(scaled) >= 10 ? 1 : 2))}${suffix}`;
}
