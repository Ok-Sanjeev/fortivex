# Production Dockerfile for FORTIVEX
FROM node:20-alpine

# Set working directory
WORKDIR /app

# Copy package descriptors
COPY package*.json ./

# Install production dependencies
RUN npm ci --only=production

# Copy source code (db/ is excluded via .dockerignore)
COPY --chown=node:node . .

# Ensure writable db directory for mounted volumes under non-root user
RUN mkdir -p /app/db && chown -R node:node /app/db

# Expose server port
EXPOSE 3000

# Set environment variables
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0

# Run as non-root user
USER node

# Start server
CMD ["node", "server.js"]
