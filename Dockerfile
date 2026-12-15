FROM node:20-alpine
WORKDIR /app
# Docker CLI (client only) so the backend can talk to the host Docker daemon.
# The compose file mounts /var/run/docker.sock for this.
RUN apk add --no-cache docker-cli git python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
RUN mkdir -p data apps logs
EXPOSE 3000
CMD ["node", "src/server.js"]
