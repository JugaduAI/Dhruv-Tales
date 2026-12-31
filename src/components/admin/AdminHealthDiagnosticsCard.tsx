import React, { useCallback, useState } from 'react';
import { Activity, RefreshCw, RotateCcw } from 'lucide-react';
import {
  getSessionPerfSnapshot,
  resetSessionPerfDiagnostics,
  type SessionPerfSnapshot,
} from '../../services/diagnostics/perfDiagnostics';

export const AdminHealthDiagnosticsCard: React.FC = () => {
  const [snapshot, setSnapshot] = useState<SessionPerfSnapshot>(() => getSessionPerfSnapshot());

  const handleRefresh = useCallback(() => {
    setSnapshot(getSessionPerfSnapshot());
  }, []);

  const handleReset = useCallback(() => {
    resetSessionPerfDiagnostics();
    setSnapshot(getSessionPerfSnapshot());
  }, []);

  const { publicCache } = snapshot;

  return (
    <section
      aria-label="Database and API Health (This Browser Session)"
      className="rounded-xl bg-[#141418] border border-white/10 p-4 sm:p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-[#F5F3EE]">
              Database &amp; API Health
            </h3>
            <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-white/[0.06] text-[#D8D3C8] border border-white/10">
              This Browser Session
            </span>
          </div>
          <p className="text-xs text-[#9B968B]">
            In-memory diagnostics captured only in this browser tab. Zero Supabase writes, tokens,
            query strings, or signed URLs are stored.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white/[0.06] hover:bg-white/10 text-[#F5F3EE] border border-white/10 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white/[0.04] hover:bg-white/10 text-[#B8B2A6] border border-white/10 transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            Reset
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] p-3">
          <p className="text-[11px] text-[#9B968B]">API Requests</p>
          <p className="mt-1 text-lg font-semibold text-[#F5F3EE] tabular-nums">
            {snapshot.totalRequests}
          </p>
          <p className="text-[11px] text-[#7E796F] tabular-nums">
            {snapshot.succeeded} ok · {snapshot.failed} err
          </p>
        </div>

        <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] p-3">
          <p className="text-[11px] text-[#9B968B]">Timeouts / Down</p>
          <p className="mt-1 text-lg font-semibold text-[#F5F3EE] tabular-nums">
            {snapshot.timedOut + snapshot.unreachable}
          </p>
          <p className="text-[11px] text-[#7E796F] tabular-nums">
            {snapshot.timedOut} timeout · {snapshot.unreachable} net · {snapshot.cancelled} cancelled
          </p>
        </div>

        <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] p-3">
          <p className="text-[11px] text-[#9B968B]">Avg Latency</p>
          <p className="mt-1 text-lg font-semibold text-[#F5F3EE] tabular-nums">
            {snapshot.totalRequests > 0 ? `${snapshot.avgLatencyMs}ms` : '—'}
          </p>
          <p className="text-[11px] text-[#7E796F]">Rolling 200 calls</p>
        </div>

        <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] p-3">
          <p className="text-[11px] text-[#9B968B]">P95 Latency</p>
          <p className="mt-1 text-lg font-semibold text-[#E5A93C] tabular-nums">
            {snapshot.totalRequests > 0 ? `${snapshot.p95LatencyMs}ms` : '—'}
          </p>
          <p className="text-[11px] text-[#7E796F]">Session window</p>
        </div>

        <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] p-3">
          <p className="text-[11px] text-[#9B968B]">Public Catalog Cache</p>
          <p className="mt-1 text-lg font-semibold text-[#F5F3EE] tabular-nums">
            {publicCache.hits + publicCache.misses > 0 ? `${publicCache.hitRatePct}%` : '—'}
          </p>
          <p className="text-[11px] text-[#7E796F] tabular-nums">
            {publicCache.hits} hit · {publicCache.misses} miss
          </p>
        </div>

        <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] p-3">
          <p className="text-[11px] text-[#9B968B]">Catalog Coalesced</p>
          <p className="mt-1 text-lg font-semibold text-[#F5F3EE] tabular-nums">
            {publicCache.coalesced}
          </p>
          <p className="text-[11px] text-[#7E796F] tabular-nums">
            {publicCache.size} cached keys
          </p>
        </div>
      </div>

      {([['Wallet reads by reason', snapshot.walletReads], ['Playback URL outcomes', snapshot.playbackOutcomes]] as const).map(([title, counts]) =>
        Object.keys(counts).length > 0 && <div key={title} className="text-xs text-[#B8B2A6]">
          <strong>{title}</strong>
          <div className="mt-1 flex flex-wrap gap-3">{Object.entries(counts).map(([key,count]) =>
            <span key={key}>{key.replaceAll('_',' ')} · {count}</span>)}</div>
        </div>)}
      <p className="text-[11px] text-[#8A857B]">
        API Requests tracks <code className="text-[#B8B2A6]">/api/*</code> worker calls only.
        Public Catalog Cache tracks shared Supabase metadata reads (categories, stories, episodes,
        site settings); cold single-pass navigation (e.g. Home &rarr; Wallet &rarr; Admin) records
        initial misses until catalog keys are queried again or served from React state.
      </p>

      <div className="rounded-lg bg-[#0E0E12] border border-white/[0.07] overflow-hidden">
        <div className="px-3 py-2 border-b border-white/[0.07] flex items-center justify-between">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-[#A39E93]">
            Slowest Endpoint Categories (Local)
          </h4>
          <span className="text-[11px] text-[#7E796F]">Normalized paths only</span>
        </div>

        {snapshot.slowEndpoints.length === 0 ? (
          <p className="px-3 py-4 text-xs text-[#7E796F]">
            No API requests recorded in this browser session yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-[11px] text-[#7E796F] border-b border-white/[0.06]">
                <tr>
                  <th className="px-3 py-2 font-medium">Endpoint</th>
                  <th className="px-3 py-2 font-medium text-right">Calls</th>
                  <th className="px-3 py-2 font-medium text-right">Errors</th>
                  <th className="px-3 py-2 font-medium text-right">Avg</th>
                  <th className="px-3 py-2 font-medium text-right">Max</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {snapshot.slowEndpoints.map((row) => (
                  <tr key={row.endpoint} className="text-[#D8D3C8]">
                    <td className="px-3 py-2 font-mono text-[11px] text-[#F5F3EE] truncate max-w-[260px]">
                      {row.endpoint}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{row.count}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {row.failures > 0 ? (
                        <span className="text-amber-300">{row.failures}</span>
                      ) : (
                        '0'
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{row.avgMs}ms</td>
                    <td className="px-3 py-2 text-right tabular-nums text-[#9B968B]">
                      {row.maxMs}ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
};
