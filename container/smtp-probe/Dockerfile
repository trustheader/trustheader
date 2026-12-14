FROM node:26-alpine

WORKDIR /app
COPY protocol.mjs server.mjs ./

USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
