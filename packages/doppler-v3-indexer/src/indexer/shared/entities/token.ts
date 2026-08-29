import { Context } from "ponder:registry";
import { token } from "ponder.schema";
import { Address, zeroAddress } from "viem";
import { DERC20ABI } from "@app/abis";

export const insertTokenIfNotExists = async ({
  tokenAddress,
  creatorAddress,
  timestamp,
  context,
  isDerc20 = false,
  poolAddress,
}: {
  tokenAddress: Address;
  creatorAddress: Address;
  timestamp: bigint;
  context: Context;
  isDerc20?: boolean;
  poolAddress?: Address;
}) => {
  const { db, network } = context;

  let multiCallAddress = {};
  if (network.name == "ink") {
    multiCallAddress = {
      multicallAddress: "0xcA11bde05977b3631167028862bE2a173976CA11",
    };
  }
  const address = tokenAddress.toLowerCase() as `0x${string}`;

  const existingToken = await db.find(token, {
    address,
  });

  if (existingToken?.isDerc20 && !existingToken?.pool && poolAddress) {
    await db.update(token, { address }).set({
      pool: poolAddress,
    });
  } else if (existingToken) {
    return existingToken;
  }

  const chainId = BigInt(network.chainId);

  // ignore pool field for native tokens
  if (address == zeroAddress) {
    return await db.insert(token).values({
      address: address.toLowerCase() as `0x${string}`,
      chainId,
      name: "Ether",
      symbol: "ETH",
      decimals: 18,
      creatorAddress: zeroAddress,
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
      totalSupply: 0n,
      isDerc20: false,
    });
  } else {
    const [
      nameResult,
      symbolResult,
      decimalsResult,
      totalSupplyResult,
      tokenURIResult,
    ] = await context.client.multicall({
      contracts: [
        {
          abi: DERC20ABI,
          address,
          functionName: "name",
        },
        {
          abi: DERC20ABI,
          address,
          functionName: "symbol",
        },
        {
          abi: DERC20ABI,
          address,
          functionName: "decimals",
        },
        {
          abi: DERC20ABI,
          address,
          functionName: "totalSupply",
        },
        {
          abi: DERC20ABI,
          address,
          functionName: "tokenURI",
        },
      ],
      ...multiCallAddress,
    });

    const tokenURI = tokenURIResult?.result;
    let tokenUriData: unknown;
    let image: string | undefined;
    if (tokenURI?.startsWith("ipfs://")) {
      try {
        const metadataUrl = buildPinataMetadataUrl(tokenURI);
        if (metadataUrl) {
          tokenUriData = await fetchMetadata(metadataUrl);
        }
        if (
          tokenUriData &&
          typeof tokenUriData === "object" &&
          "image" in tokenUriData &&
          typeof tokenUriData.image === "string" &&
          tokenUriData.image.startsWith("ipfs://")
        ) {
          image = tokenUriData.image;
        }
      } catch (error) {
        console.error(
          `Failed to fetch IPFS metadata for token ${address}:`,
          error,
        );
      }
    } else if (isAllowedOharaTokenUri(tokenURI)) {
      try {
        tokenUriData = await fetchMetadata(tokenURI);
        if (
          tokenUriData &&
          typeof tokenUriData === "object" &&
          "image" in tokenUriData &&
          typeof tokenUriData.image === "string" &&
          tokenUriData.image.startsWith("https://")
        ) {
          image = tokenUriData.image;
        }
      } catch (error) {
        console.error(
          `Failed to fetch Ohara metadata for token ${address}:`,
          error,
        );
      }
    }

    return await context.db
      .insert(token)
      .values({
        address: address.toLowerCase() as `0x${string}`,
        chainId,
        name: nameResult?.result ?? `Unknown Token (${address})`,
        symbol: symbolResult?.result ?? "???",
        decimals: decimalsResult.result ?? 18,
        totalSupply: totalSupplyResult.result ?? 0n,
        creatorAddress,
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        isDerc20,
        image,
        tokenUriData,
        pool: isDerc20 ? poolAddress : undefined,
        derc20Data: isDerc20 ? address : undefined,
      })
      .onConflictDoUpdate((row) => ({
        pool: row.pool,
      }));
  }
};

export const updateToken = async ({
  tokenAddress,
  context,
  update,
}: {
  tokenAddress: Address;
  context: Context;
  update: Partial<typeof token.$inferInsert>;
}): Promise<typeof token.$inferSelect> => {
  const { db } = context;

  const address = tokenAddress.toLowerCase() as `0x${string}`;

  return await db
    .update(token, {
      address,
    })
    .set(update);
};


const MAX_METADATA_BYTES = 1024 * 1024;
const ALLOWED_OHARA_HOST = ".ohara.ai";

function buildPinataMetadataUrl(tokenURI: string): string | undefined {
  const gateway = process.env.PINATA_GATEWAY_URL?.trim();
  const gatewayKey = process.env.PINATA_GATEWAY_KEY?.trim();
  const cid = tokenURI.slice("ipfs://".length);

  if (
    !gateway ||
    !cid ||
    cid.length > 256 ||
    /[?#\\\s]/.test(cid) ||
    !/^[A-Za-z0-9._~!$&'()*+,;=:@/%-]+$/.test(cid) ||
    !/^[A-Za-z0-9.-]+(?::\d+)?$/.test(gateway)
  ) {
    return undefined;
  }

  const encodedCid = cid.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`https://${gateway}/ipfs/${encodedCid}`);
  if (gatewayKey) {
    url.searchParams.set("pinataGatewayToken", gatewayKey);
  }
  return url.toString();
}

function isAllowedOharaTokenUri(tokenURI: string | undefined): tokenURI is string {
  if (!tokenURI) return false;

  try {
    const url = new URL(tokenURI);
    const hostname = url.hostname.toLowerCase();
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (hostname === ALLOWED_OHARA_HOST.slice(1) ||
        hostname.endsWith(ALLOWED_OHARA_HOST))
    );
  } catch {
    return false;
  }
}

async function fetchMetadata(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: "manual" });
  if (!response.ok || response.status >= 300 || !response.body) {
    return undefined;
  }

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_METADATA_BYTES) {
    return undefined;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_METADATA_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))));
}
