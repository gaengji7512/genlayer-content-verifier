"use client";

import { useState } from "react";
import { ArrowRightIcon } from "@/components/icons";

type Example = {
  label: string;
  url: string;
  keyword: string;
  expectedMatch: boolean;
};

const EXAMPLES: Example[] = [
  {
    label: "Try: this repository",
    url: "https://github.com/gaengji7512/genlayer-content-verifier",
    keyword: "ContentVerifier",
    expectedMatch: true,
  },
  {
    label: "Try: GenLayer docs",
    url: "https://docs.genlayer.com",
    keyword: "Intelligent Contracts",
    expectedMatch: true,
  },
  {
    label: "Try: GenLayer site",
    url: "https://genlayer.com",
    keyword: "The Adjudication Layer for the Agentic Economy",
    expectedMatch: true,
  },
  {
    label: "Try: expected false",
    url: "https://example.com",
    keyword: "announces an airdrop",
    expectedMatch: false,
  },
];

export function VerifyForm({
  onSubmit,
  ready,
}: {
  onSubmit: (url: string, keyword: string) => void;
  ready: boolean;
}) {
  const [url, setUrl] = useState("");
  const [keyword, setKeyword] = useState("");
  const [error, setError] = useState<string | null>(null);

  function applyExample(example: Example) {
    // Always replace both fields so a chip never leaves a stale condition behind.
    setUrl(example.url);
    setKeyword(example.keyword);
    setError(null);
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUrl = url.trim();
    const trimmedKeyword = keyword.trim();

    if (!/^https?:\/\/[^\s]+$/i.test(trimmedUrl)) {
      setError("Enter an absolute http:// or https:// URL.");
      return;
    }
    if (trimmedUrl.length > 2048) {
      setError("The URL is longer than the contract allows (2048 characters).");
      return;
    }
    if (!trimmedKeyword) {
      setError("Add the keyword or condition the page must satisfy.");
      return;
    }
    if (trimmedKeyword.length > 500) {
      setError("The condition is longer than the contract allows (500 characters).");
      return;
    }
    setError(null);
    onSubmit(trimmedUrl, trimmedKeyword);
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label className="label" htmlFor="verify-url">
          Web page URL
        </label>
        <input
          id="verify-url"
          className="input mono"
          placeholder="https://example.com/article"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          autoComplete="url"
          spellCheck={false}
          inputMode="url"
        />
      </div>

      <div>
        <label className="label" htmlFor="verify-keyword">
          Condition the page must satisfy
        </label>
        <input
          id="verify-keyword"
          className="input"
          placeholder="e.g. mentions ContentVerifier, or announces an airdrop"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          maxLength={500}
        />
        <p className="mt-1.5 text-[11px] leading-relaxed text-mist-600">
          A keyword, a phrase, or a short yes/no condition. Validators fetch the page
          themselves and judge only its own content.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {EXAMPLES.map((example) => (
          <button
            key={example.label}
            type="button"
            className={`rounded-full border px-2.5 py-1 text-[11px] transition ${
              example.expectedMatch
                ? "border-white/10 bg-white/[0.02] text-mist-300 hover:border-iris-400/40 hover:text-white"
                : "border-amber-400/25 bg-amber-400/[0.06] text-amber-200 hover:border-amber-300/50 hover:text-amber-100"
            }`}
            onClick={() => applyExample(example)}
          >
            {example.label}
          </button>
        ))}
      </div>
      <p className="text-[11px] leading-relaxed text-mist-600">
        Each chip fills both the URL and a condition. “Try: expected false” is a
        mismatch example.
      </p>

      {error ? (
        <p className="rounded-lg border border-rose-400/25 bg-rose-400/[0.06] px-3 py-2 text-xs text-rose-300">
          {error}
        </p>
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <button type="submit" className="btn-primary w-full sm:w-auto" disabled={!ready}>
          <ArrowRightIcon className="h-4 w-4" />
          Verify on-chain
        </button>
        <p className="text-[11px] leading-relaxed text-mist-600 sm:text-right">
          {ready
            ? "One transaction · one request_id · submit more while others run"
            : "Preparing a funded Studio signer and the public contract…"}
        </p>
      </div>
    </form>
  );
}
