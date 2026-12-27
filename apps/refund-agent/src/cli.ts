import { TomatoDatabase, generateApiKey, loadConfig } from '@tomato/shared';
import { runRefundAgent } from './index.js';

const config = loadConfig();
const complaint =
  process.argv.slice(2).join(' ') ||
  'My biryani in order ORD-1001 arrived cold and 35 minutes late. Please call me at 9876543210 or email aarav@example.com for my refund.';

async function main() {
  let apiKey = process.env.TOMATO_API_KEY ?? '';
  if (!apiKey) {
    const db = new TomatoDatabase(config.sqlitePath);
    db.ensureDefaultPolicies();
    let team = db.getTeamBySlug('customer-support');
    if (!team) {
      team = db.createTeam({
        name: 'Customer Support',
        slug: 'customer-support',
        routingStrategy: 'cheapest',
        rpmLimit: 120,
        budgetInr: 1000,
      });
    }
    const { rawKey, keyPrefix, keyHash } = generateApiKey('support');
    db.createApiKey({ teamId: team.id, name: 'refund-agent-cli', keyPrefix, keyHash });
    apiKey = rawKey;
    db.close();
  }

  console.log('🍅 Tomato Refund-Resolution Agent');
  console.log('Complaint:', complaint);
  console.log('Gateway:  ', config.gatewayUrl);
  console.log('---');

  const result = await runRefundAgent({
    gatewayUrl: config.gatewayUrl,
    apiKey,
    complaint,
  });

  for (const s of result.steps) {
    if (s.type === 'tool_call') {
      console.log(`  [Tool] ${s.name}(${JSON.stringify(s.input)}) -> ${JSON.stringify(s.output)}`);
    } else {
      console.log(`  [LLM]  ${s.name} (${s.latencyMs}ms, ₹${s.costInr}) trace=${s.traceId}`);
    }
  }
  console.log('---');
  console.log('Final Response:', result.finalResponse);
  console.log(`Total: ${result.totalTokens} tokens | ₹${result.totalCostInr} | ${result.totalLatencyMs}ms | Traces: ${result.traceIds.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
