import http from 'http';
import fs from 'fs';

const pools = JSON.parse(fs.readFileSync('mev_pools.json', 'utf8'));
const TOP_N = Number(process.env.TOP_N || '20');
const MIN_LIQ = Number(process.env.MIN_LIQ_WETH || '0.5');

const majors = pools.slice(0, TOP_N);
const smalls = pools.slice(TOP_N).filter((p: any) => p.totalLiquidityWeth >= MIN_LIQ);

const matches: { totalFee: number; text: string }[] = [];

for (const m of majors) {
  const mSet = new Set(m.mevTimestamps);
  for (const s of smalls) {
    if (m.fee == null || s.fee == null) continue;
    if (!s.mevTimestamps.some((t: number) => mSet.has(t))) {
      const totalFee = m.fee + s.fee;
      matches.push({
        totalFee,
        text: `${m.pair} (${m.pool}) - ${s.pair} (${s.pool}) [fees: ${m.fee} + ${s.fee} = ${totalFee}]`,
      });
    }
  }
}

matches.sort((a, b) => a.totalFee - b.totalFee);
const out = matches.map((x, i) => `${i + 1}. ${x.text}`).join('\n');

fs.writeFileSync('non_overlapping_pairs.txt', out);
console.log(`DONE | totalPairs=${matches.length}`);
console.log(matches.slice(0, 30).map((x, i) => `${i + 1}. ${x.text}`).join('\n'));

http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="non_overlapping_pairs.txt"' });
  res.end(out);
}).listen(Number(process.env.PORT || 3000), () => console.log('READY_FOR_DOWNLOAD'));
