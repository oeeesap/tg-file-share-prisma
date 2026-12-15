FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev && npm install prisma@^6 --no-save
COPY prisma ./prisma
RUN npx prisma generate
COPY src ./src
EXPOSE 3000
CMD ["sh", "-c", "npx prisma db push --skip-generate && node src/server.js"]
