import { createPublicClient, http, parseAbi, getAddress, type Address } from 'viem';
import { base } from 'viem/chains';
import httpServer from 'http';
import fs from 'fs';

const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL!, { timeout: 20000, retryCount: 0 }) });
const TARGET = getAddress(process.env.TARGET_TOKEN || '0x4200000000000000000000000000000000000006');
const TOP_N = Number(process.env.TOP_N || '20');
const MIN_USD = Number(process.env.MIN_LIQ_USD || '500');
const MAX_FEE_C = Number(process.env.MAX_FEE_C || '3500');
const DELAY_MS = Number(process.env.DELAY_MS || '450');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pools = JSON.parse(fs.readFileSync('mev_pools.json', 'utf8'));

const usdcPool = pools.find((p: any) => p.pair === 'WETH/USDC');
const wethUsd = usdcPool
  ? parseFloat(usdcPool.liquidity.token1) / parseFloat(usdcPool.liquidity.token0)
  : 1475;
const minTarget = MIN_USD / wethUsd;

const tokenPriceTarget = new Map<string, { rate: number; sym: string }>();
for (const p of pools) {
  const isT0Target = p.token0.toLowerCase() === TARGET.toLowerCase();
  const otherAddr = (isT0Target ? p.token1 : p.token0).toLowerCase();
  const [tStr, oStr] = isT0Target
    ? [p.liquidity.token0, p.liquidity.token1]
    : [p.liquidity.token1, p.liquidity.token0];
  const tAmt = parseFloat(tStr);
  const oAmt = parseFloat(oStr);
  const sym = oStr.split(' ')[1] || 'UNK';
  if (tAmt > 0 && oAmt > 0 && !tokenPriceTarget.has(otherAddr)) {
    tokenPriceTarget.set(otherAddr, { rate: tAmt / oAmt, sym });
  }
}

const V3_ABI = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const CL_ABI = parseAbi(['function getPool(address,address,int24) view returns (address)']);
const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)']);

const V3_FACTORIES: Address[] = [
  '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
  '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
];
const V3_FEES = [100, 500, 3000];
const AERO_CL = '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A' as Address;
const AERO_TICKS = [1, 10, 50, 100, 200];
const AERO_CL_FEE_ABI = parseAbi(['function getSwapFee(address) view returns (uint24)']);

const otherToken = (p: any): Address =>
  getAddress(p.token0.toLowerCase() === TARGET.toLowerCase() ? p.token1 : p.token0);

async function safeMulticall(contracts: any[]) {
  while (true) {
    try {
      const res = await pub.multicall({ contracts, allowFailure: true });
      await sleep(DELAY_MS);
      return res;
    } catch (e: any) {
      if (e?.status === 429 || String(e?.message).includes('429')) {
        await sleep(5000);
        continue;
      }
      throw e;
    }
  }
}

async function findBestBridge(tokA: Address, tokB: Address) {
  const infoA = tokenPriceTarget.get(tokA.toLowerCase());
  const infoB = tokenPriceTarget.get(tokB.toLowerCase());
  if (!infoA || !infoB || infoA.sym.toLowerCase() === infoB.sym.toLowerCase()) return null;

  const calls = [
    ...V3_FACTORIES.flatMap((f) =>
      V3_FEES.map((fee) => ({ address: f, abi: V3_ABI, functionName: 'getPool' as const, args: [tokA, tokB, fee] }))
    ),
    ...AERO_TICKS.map((ts) => ({ address: AERO_CL, abi: CL_ABI, functionName: 'getPool' as const, args: [tokA, tokB, ts] })),
  ];

  const res = await safeMulticall(calls);
  const candidates: { pool: Address; fee: number | null }[] = [];
  res.forEach((r: any, idx: number) => {
    if (r.status === 'success' && r.result !== '0x0000000000000000000000000000000000000000') {
      const isV3 = idx < V3_FACTORIES.length * V3_FEES.length;
      candidates.push({ pool: getAddress(r.result as string), fee: isV3 ? V3_FEES[idx % V3_FEES.length] : null });
    }
  });
  if (!candidates.length) return null;

  const det = await safeMulticall([
    { address: tokA, abi: ERC20_ABI, functionName: 'decimals' as const },
    { address: tokB, abi: ERC20_ABI, functionName: 'decimals' as const },
    ...candidates.flatMap((c) => [
      { address: tokA, abi: ERC20_ABI, functionName: 'balanceOf' as const, args: [c.pool] },
      { address: tokB, abi: ERC20_ABI, functionName: 'balanceOf' as const, args: [c.pool] },
      { address: AERO_CL, abi: AERO_CL_FEE_ABI, functionName: 'getSwapFee' as const, args: [c.pool] },
    ]),
  ]);

  const decA = det[0].status === 'success' ? Number(det[0].result) : 18;
  const decB = det[1].status === 'success' ? Number(det[1].result) : 18;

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
  const majors = pools.slice(0, TOP_N).filter((p: any) => p.totalLiquidityWeth >= minTarget && p.fee != null);
  const smalls = pools.slice(TOP_N).filter((p: any) => p.totalLiquidityWeth >= minTarget && p.fee != null);

  const bridgeCache = new Map<string, Awaited<ReturnType<typeof findBestBridge>>>();
  const keysToFetch: [string, Address, Address][] = [];

  for (const m of majors) {
    const mSet = new Set(m.mevTimestamps);
    const tA = otherToken(m);
    for (const s of smalls) {
      if (m.pool === s.pool) continue;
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

  console.log(`CHECKING_BRIDGES | target=${TARGET} | uniqueTokenPairs=${keysToFetch.length} | minUsd=$${MIN_USD}`);
  for (let i = 0; i < keysToFetch.length; i++) {
    const [key, tA, tB] = keysToFetch[i];
    bridgeCache.set(key, await findBestBridge(tA, tB));
    if ((i + 1) % 50 === 0) console.log(`PROGRESS | ${i + 1}/${keysToFetch.length}`);
  }

  const routes: { totalFee: number; line: string }[] = [];

  for (const m of majors) {
    const mSet = new Set(m.mevTimestamps);
    const tA = otherToken(m);
    for (const s of smalls) {
      if (m.pool === s.pool) continue;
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
        if (!c || c.pool === m.pool || c.pool === s.pool) continue;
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
