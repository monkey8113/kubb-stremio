FROM mcr.microsoft.com/playwright:v1.58.2-noble
WORKDIR /app
RUN npm install --no-audit --no-fund playwright@1.58.2
COPY server.cjs .
RUN install -d -m 700 -o pwuser -g pwuser /app/config
USER pwuser
EXPOSE 7000
CMD ["node", "server.cjs"]
