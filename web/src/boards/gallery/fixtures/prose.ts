/** One piece of markdown drawn by every surface that shows an agent's or a member's words (../../../pair/prose.tsx):
 * a heading, a list, a quote, a table, code inline and in a block, links of each kind and a rule. The chat, the session
 * brick and a prose brick each have a `prose` scene of it, so the three can be laid side by side (t-2494). */
export const proseSample = `## Pump readings this week

The pump held all week. Three things to know:

1. The breaker has **not** opened since Tuesday.
2. Current draw stayed under \`2.1 A\`; the spike on Monday was the probe, not the pump.
3. The filter foam wants a rinse in pond water — see t-412.

> Rinse the foam in pond water only: tap water kills the bacteria the filter depends on.

| Day | Peak draw | Run time | Breaker |
| --- | ---: | --- | --- |
| Mon | 2.4 A | 14 h | held |
| Tue | 2.0 A | 14 h | held |
| Wed | 1.9 A | 13 h | held |

\`\`\`bash
loom pump log --since monday | grep -c trip
\`\`\`

- The readings are on [the pump page](https://docs.example/pond/pump).
- The fix is in https://github.com/example/garden/pull/12.

---

Next check is on Friday.`;
