[Latch](../README.md) / [Documentation](../README.md#documentation)

# Local development

Install **Node.js 22+**, Git, `ripgrep` (`rg`), and `fd` (`fd` or `fdfind`).

```sh
npm install
npm run build   # Compile TypeScript to dist/
npm test        # Build and run all test suites
```

Run the server directly on your machine:

```sh
PUBLIC_BASE_URL=http://localhost:8787 \
ADMIN_PASSPHRASE='replace-with-a-long-local-passphrase' \
JWT_SECRET="$(openssl rand -base64 48)" \
WORKSPACE_DIR="$PWD" \
STATE_DIR=/tmp/latch-mcp-state \
npm start
```
