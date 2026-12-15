FROM node:24-alpine
WORKDIR /app
COPY server.js index.html config.json ./
COPY assets ./assets
# /data must be the app's data folder on the host, or saved codes are lost on redeploy.
ENV PORT=3081 GATE_DB=/data/gate.db TRUST_PROXY=1
EXPOSE 3081
CMD ["node", "server.js"]
