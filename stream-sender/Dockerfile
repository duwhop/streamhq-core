FROM node:20-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json *.js ./
RUN mkdir -p /data && chmod 700 /data
CMD ["node", "sender.js"]
