import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const { app } = createApp(config);

app.listen(config.port, () => {
  console.log(`fitbit-health MCP listening on :${config.port}, public URL ${new URL('/mcp', config.publicUrl).href}`);
});
