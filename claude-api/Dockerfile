FROM node:24-slim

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

COPY package*.json ./
RUN npm install

COPY . .

# uid 1000 so the 0600 token files mounted from the host are readable.
RUN mkdir -p /home/claude && chown -R 1000:1000 /app /home/claude

USER 1000:1000

EXPOSE 3100

CMD ["node", "src/index.js"]
