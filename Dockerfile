FROM node:20-alpine

# Install the Stream Deck CLI
RUN npm install -g @elgato/cli

WORKDIR /app

# Copy package files first for better layer caching
COPY package.json package-lock.json* ./
RUN npm install

# Copy the rest of the source
COPY . .

# Default command: build the plugin
CMD ["npm", "run", "build"]
