import { NextResponse } from "next/server";
import { PUBLIC_DEPLOYMENT } from "@/lib/deployment";

export const dynamic = "force-static";

export function GET() {
  return NextResponse.json(
    {
      status: "ok",
      contract: "ContentVerifier",
      network: PUBLIC_DEPLOYMENT.network,
      address: PUBLIC_DEPLOYMENT.contractAddress,
      deployTx: PUBLIC_DEPLOYMENT.deployTx,
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    },
  );
}
