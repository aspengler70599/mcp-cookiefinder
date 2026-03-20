mcp-cookie-crawler
==================


Tool for cereating a cookie report for the MCP.

## Requirements
- Node.js 16.x
- npm 7.x
- Chromium 100.x
- Playwright 1.19.x
- Node.js-Paket `playwright-core`
- Node.js-Paket `playwright-chromium`

### Getting Started

Edit `crawler.config.json`.
```json
{
"startUrl": "https://www.domain.tld",
"maxPages": 50,
"timeout": 15000,
"consentSelector": "auto"
}
```
Execute `npm install` and `npx playwright install chromium`.
Execute cookie crawler `node cookie-crawler.mjs`

You will find the results in ``cookies-report.json``