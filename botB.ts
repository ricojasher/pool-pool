import { createPublicClient, http, parseAbi, getAddress, type Address } from 'viem';
import { base } from 'viem/chains';
import httpServer from 'http';
import fs from 'fs';

const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL!, { timeout: 20000 }) });
const WETH = '0x4200000000000000000000000000000000000006' as Address;
const TOP_N = Number(process.env.TOP_N || '20');
const MIN_USD = Number(process.env.MIN_LIQ_USD || '500');
const MAX_FEE_C = Number(process.env.MAX_FEE_C || '2500'); // < 0.25%
const DELAY_MS = Number(process.env.DELAY_MS || '250');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pools = JSON.parse(fs.readFileSync('mev_pools.json', 'utf8'));

// Derive live WETH/USD price from top WETH/USDC pool & token->WETH rates from mev_pools.json
const usdcPool = pools.find((p: any) => p.pair === 'WETH/USDC');
const wethUsd = usdcPool
  ? parseFloat(usdcPool.liquidity.token1) / parseFloat(usdcPool.liquidity.token0)
  : 1475;
const minWeth = MIN_USD / wethUsd;

const tokenPriceWeth = new Map<string, { rate: number; dec: number; sym: string }>();
for (const p of pools) {
  const isT0Weth = p.token0.toLowerCase() === WETH.toLowerCase();
  const otherAddr = (isT0Weth ? p.token1 : p.token0).toLowerCase();
  const [wStr, oStr] = isT0Weth
    ? [p.liquidity.token0, p.liquidity.token1]
    : [p.liquidity.token1, p.liquidity.token0];
  const wAmt = parseFloat(wStr);
  const oAmt = parseFloat(oStr);
  const sym = oStr.split(' ')[1] || 'UNK';
  if (wAmt > 0 && oAmt > 0 && !tokenPriceWeth.has(otherAddr)) {
    tokenPriceWeth.set(otherAddr, { rate: wAmt / oAmt, dec: 18, sym });
  }
}

const FACTORY_ABI = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
  'function getPool(address,address,int24) view returns (address)',
]);
const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)']);

const V3_FACTORIES: Address[] = [
  '0x33128a8fC17869897dcE68Ed026d694621f6FDfD', // Uniswap V3
  '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', // PancakeSwap V3
];
const V3_FEES = [100, 500]; // < 2500 (0.25%)
const AERO_CL = '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A' as Address;
const AERO_TICKS = [1, 10, 50, 100]; // low-fee Slipstream tiers
const AERO_CL_FEE_ABI = parseAbi(['function getSwapFee(address) view returns (uint24)']);

const otherToken = (p: any): Address =>
  getAddress(p.token0.toLowerCase() === WETH.toLowerCase() ? p.token1 : p.token0);

async function findBestBridge(tokA: Address, tokB: Address) {
  const calls = [
    ...V3_FACTORIES.flatMap((f) =>
      V3_FEES.map((fee) => ({ address: f, abi: FACTORY_ABI, functionName: 'getPool' as const, args: [tokA, tokB, fee] }))
    ),
    ...AERO_TICKS.map((ts) => ({ address: AERO_CL, abi: FACTORY_ABI, functionName: 'getPool' as const, args: [tokA, tokB, ts] })),
  ];

  const res = await pub.multicall({ contracts: calls, allowFailure: true });
  await sleep(DELAY_MS);

  const candidates: { pool: Address; fee: number | null }[] = [];
  res.forEach((r, idx) => {
    if (r.status === 'success' && r.result !== '0x0000000000000000000000000000000000000000') {
      const isV3 = idx < V3_FACTORIES.length * V3_FEES.length;
      candidates.push({ pool: getAddress(r.result as string), fee: isV3 ? V3_FEES[idx % V3_FEES.length] : null });
    }
  });
  if (!candidates.length) return null;

  // Fetch balances, decimals, and Slipstream fees in one multicall
  const detailCalls = [
    { address: tokA, abi: ERC20_ABI, functionName: 'decimals' as const },
    { address: tokB, abi: ERC20_ABI, functionName: 'decimals' as const },
    ...candidates.flatMap((c) => [
      { address: tokA, abi: ERC20_ABI, functionName: 'balanceOf' as const, args: [c.pool] },
      { address: tokB, abi: ERC20_ABI, functionName: 'balanceOf' as const, args: [c.pool] },
      { address: AERO_CL, abi: AERO_CL_FEE_ABI, functionName: 'getSwapFee' as const, args: [c.pool] },
    ]),
  ];

  const det = await pub.multicall({ contracts: detailCalls, allowFailure: true });
  await sleep(DELAY_MS);

  const decA = det[0].status === 'success' ? Number(det[0].result) : 18;
  const decB = det[1].status === 'success' ? Number(det[1].result) : 18;
  const infoA = tokenPriceWeth.get(tokA.toLowerCase());
  const infoB = tokenPriceWeth.get(tokB.toLowerCase());
  if (!infoA || !infoB) return null;

  let best: { pool: Address; fee: number; usdLiq: number; score: number; pair: string } | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const [bAr, bBr, feeR] = det.slice(2 + i * 3, 2 + i * 3 + 3);
    const fee = candidates[i].fee ?? (feeR.status === 'success' ? Number(feeR.result) : 99999);
    if (fee >= MAX_FEE_C) continue;

    const balA = bAr.status === 'success' ? Number(bAr.result) / 10 ** decA : 0;
    const balB = bBr.status === 'success' ? Number(bBr.result) / 10 ** decB : 0;
    const usdLiq = (balA * infoA.rate + balB * infoB.rate) * wethUsd;
    if (usdLiq < MIN_USD) continue;

    const score = usdLiq / fee;
    if (!best || score > best.score) {
      best = { pool: candidates[i].pool, fee, usdLiq, score, pair: `${infoA.sym}/${infoB.sym}` };
    }
  }
  return best;
}

async function main() {
  const majors = pools.slice(0, TOP_N).filter((p: any) => p.totalLiquidityWeth >= minWeth && p.fee != null);
  const smalls = pools.slice(TOP_N).filter((p: any) => p.totalLiquidityWeth >= minWeth && p.fee != null);

  // Deduplicate unique (tokA, tokB) pairs needing a 3rd bridge pool
  const bridgeCache = new Map<string, Awaited<ReturnType<typeof findBestBridge>>>();
  const keysToFetch: [string, Address, Address][] = [];

  for (const m of majors) {
    const mSet = new Set(m.mevTimestamps);
    const tA = otherToken(m);
    for (const s of smalls) {
      if (s.mevTimestamps.some((t: number) => mSet.has(t))) continue;
      const tB = otherToken(s);
      if (tA === tB) continue;
      const key = [tA.toLowerCase(), tB.toLowerCase()].sort().join('-');
      if (!bridgeCache.has(key)) {
        bridgeCache.set(key, null);
        keysToFetch.push([key, tA, tB]);
      }
    }
  }

  console.log(`CHECKING_BRIDGES | uniqueTokenPairs=${keysToFetch.length} | minUsd=$${MIN_USD}`);
  for (const [key, tA, tB] of keysToFetch) {
    bridgeCache.set(key, await findBestBridge(tA, tB));
  }

  const routes: { totalFee: number; line: string }[] = [];

  for (const m of majors) {
    const mSet = new Set(m.mevTimestamps);
    const tA = otherToken(m);
    for (const s of smalls) {
      if (s.mevTimestamps.some((t: number) => mSet.has(t))) continue;
      const tB = otherToken(s);

      if (tA === tB) {
        const totalFee = m.fee + s.fee;
        routes.push({
          totalFee,
          line: `[2-POOL] ${m.pair} (${m.pool}) - ${s.pair} (${s.pool}) [fees: ${m.fee} + ${s.fee} = ${totalFee}]`,
        });
      } else {
        const key = [tA.toLowerCase(), tB.toLowerCase()].sort().join('-');
        const c = bridgeCache.get(key);
        if (!c) continue;
        const totalFee = m.fee + s.fee + c.fee;
        routes.push({
          totalFee,
          line: `[3-POOL] ${m.pair} (${m.pool}) - ${s.pair} (${s.pool}) - ${c.pair} (${c.pool}) [fees: ${m.fee} + ${s.fee} + ${c.fee} = ${totalFee}]`,
        });
      }
    }
  }

  routes.sort((a, b) => a.totalFee - b.totalFee);
  const out = routes.map((r, i) => `${i + 1}. ${r.line}`).join('\n');

  fs.writeFileSync('closed_routes.txt', out);
  console.log(`DONE | validClosedRoutes=${routes.length}`);
  console.log(routes.slice(0, 30).map((r, i) => `${i + 1}. ${r.line}`).join('\n'));

  httpServer.createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="closed_routes.txt"' });
    res.end(out);
  }).listen(Number(process.env.PORT || 3000), () => console.log('READY_FOR_DOWNLOAD'));
}

main().catch((e) => { console.error(e); process.exit(1); });
