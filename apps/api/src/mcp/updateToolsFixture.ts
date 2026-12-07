import { applyMcpToolsFixtureUpdate, MCP_TOOLS_FIXTURE_RELATIVE } from './mcpToolsFixture.js';

const result = await applyMcpToolsFixtureUpdate();

switch (result.action) {
  case 'unchanged':
    console.log(
      `MCP tools fixture already matches SHARED_VERSION ${result.fixture.version} (${result.fixture.toolsHash}).`,
    );
    break;
  case 'written':
    console.log(
      `Updated ${MCP_TOOLS_FIXTURE_RELATIVE} for SHARED_VERSION ${result.fixture.version} (${result.fixture.toolsHash}).`,
    );
    break;
  case 'reject':
    console.error(result.message);
    process.exitCode = 1;
    break;
  default: {
    const unexpected: never = result;
    throw new Error(`Unexpected MCP tools fixture update: ${JSON.stringify(unexpected)}`);
  }
}
