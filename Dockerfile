FROM node:18-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com

COPY index.js ./

EXPOSE 80

CMD ["node", "index.js"]