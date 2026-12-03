FROM node:24-slim

# ca-certificates and curl are required for the host-mounted `agy` ELF binary
# (Go TLS reads /etc/ssl/certs/ca-certificates.crt) and web browsing / fetch tools.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Claude Code CLI globally. The ADD busts the layer cache whenever npm
# publishes a new CLI — otherwise a rebuild reuses the old one, and with it the
# old model behind the `sonnet` alias palu-gada-bot asks for.
ADD https://registry.npmjs.org/@anthropic-ai/claude-code/latest /tmp/claude-code-latest.json
RUN npm install -g @anthropic-ai/claude-code \
    && rm -f /tmp/claude-code-latest.json

# Secondary engines, pinned. npm puts their bins in /usr/local/bin, which the
# CMD_BIN / DSH_BIN defaults in src/routes/prompt.js point at.
#   command-code 1.91.1 -> cmd (Command Code, z-ai/glm-5.3-flash)
#   @deepseek-ai/dsh 0.2.2-rc.5 -> dsh (DeepSeek Harness headless)
# --ignore-scripts: both bundles are self-contained; install scripts are not
# needed and are a supply-chain risk.
# opencode-ai@2.0.26 is NOT on npm (npm view returned 404), so OpenCode is the
# host-mounted binary from /home/solork/.opencode/bin via OPENCODE_BIN.
RUN npm install -g --ignore-scripts \
    command-code@1.91.1 \
    @deepseek-ai/dsh@0.2.2-rc.5

COPY package*.json ./
RUN npm install

COPY . .

# Run as uid/gid 1000 (`node` in node:24-slim) to match `solork` on home-server
# so OAuth token refreshes written into bind-mounted ~/.claude and
# ~/.gemini/antigravity-cli stay owned by 1000:1000 instead of root.
RUN mkdir -p /workspace /home/claude/.gemini /home/claude/.local/share /home/claude/.local/state /home/claude/.cache \
    && chown -R 1000:1000 /app /workspace /home/claude

USER 1000:1000

EXPOSE 3100

CMD ["node", "src/index.js"]
