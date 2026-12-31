"use client";

import { useEffect, useState } from "react";
import { PUBLIC_DEPLOYMENT } from "@/lib/deployment";
import { explorerAddressUrl } from "@/lib/networks";
import { createReadClient, errorMessage, readStats, type VerificationStats } from "@/lib/genlayer";
import { ExternalIcon } from "@/components/icons";

export function UsageStrip() {
  const [stats, setStats] = useState<VerificationStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const client = await createReadClient(PUBLIC_DEPLOYMENT.network);
        const data = await readStats(client, PUBLIC_DEPLOYMENT.contractAddress);
        if (!cancelled) setStats(data);
      } catch (caught) {
        if (!cancelled) setError(errorMessage(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section className="border-b border-white/[0.06] bg-ink-900/30">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div>
          <p className="eyebrow">Public usage</p>
          <p className="mt-1 text-sm text-mist-300">
            Live counters from the shared {PUBLIC_DEPLOYMENT.networkLabel} contract.
          </p>
          <a
            className="link mt-1 inline-flex items-center gap-1 text-[12px]"
            href={explorerAddressUrl(PUBLIC_DEPLOYMENT.network, PUBLIC_DEPLOYMENT.contractAddress)}
            target="_blank"
            rel="noreferrer noopener"
          >
            {PUBLIC_DEPLOYMENT.contractAddress}
            <ExternalIcon className="h-3 w-3" />
          </a>
        </div>
        <dl className="grid grid-cols-2 gap-3 sm:min-w-[240px]">
          <div className="rounded-xl border border-white/[0.07] bg-ink-950/50 px-3 py-2.5">
            <dt className="text-[10px] uppercase tracking-[0.12em] text-mist-600">Verified</dt>
            <dd className="mono mt-1 text-lg font-semibold text-white">
              {stats ? stats.verifiedCount.toLocaleString() : error ? "—" : "…"}
            </dd>
          </div>
          <div className="rounded-xl border border-white/[0.07] bg-ink-950/50 px-3 py-2.5">
            <dt className="text-[10px] uppercase tracking-[0.12em] text-mist-600">Matched</dt>
            <dd className="mono mt-1 text-lg font-semibold text-white">
              {stats ? stats.matchedCount.toLocaleString() : error ? "—" : "…"}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
