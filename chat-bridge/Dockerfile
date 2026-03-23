FROM node:20-alpine
RUN apk add --no-cache ffmpeg curl
WORKDIR /app
COPY package.json ./
RUN npm install --production
COPY . .
RUN mkdir -p /recordings
EXPOSE 9090 9091
CMD ["node", "chat-bot-bridge.js"]
