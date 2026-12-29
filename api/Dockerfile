FROM node:24-alpine

# Install build dependencies for better-sqlite3, wget for healthcheck and su-exec to drop root
RUN apk add --no-cache python3 make g++ wget su-exec

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --omit=dev

# Copy source
COPY index.js entrypoint.sh ./
RUN chmod +x entrypoint.sh

# Create data directory
RUN mkdir -p /data

EXPOSE 3001

# Runs as root only to fix data ownership, then starts the server as the node user
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node", "index.js"]
