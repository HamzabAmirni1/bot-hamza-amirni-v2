FROM node:20-slim

# Install ffmpeg, imagemagick, git, python3, pip and yt-dlp for media processing
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg imagemagick git python3 python3-pip curl \
    && pip3 install -q --break-system-packages yt-dlp \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files first for better layer caching
COPY package.json ./

# Install dependencies
RUN npm install --omit=dev

# Copy the rest of the project
COPY . .

# Expose health check port
EXPOSE 8000

# Start the bot with optimized memory limit to avoid container OOM kills (512MB Koyeb ceiling)
CMD ["node", "--expose-gc", "--optimize-for-size", "--max-old-space-size=96", "index.js"]
