FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev && npm install prisma@^6 --no-save
COPY prisma ./prisma
RUN npx prisma generate
COPY src ./src
COPY deploy/railway-start.sh ./deploy/railway-start.sh
EXPOSE 3000
CMD ["sh", "deploy/railway-start.sh"]
