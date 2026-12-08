# Builds the Vue client and the ASP.NET Core server into one image.
# The server serves the client's static files and the /api routes.

FROM node:22-alpine AS client
WORKDIR /client
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS server
WORKDIR /src
COPY server/Directory.Build.props ./
COPY server/FractalMultiverse.Api/FractalMultiverse.Api.csproj FractalMultiverse.Api/
RUN dotnet restore FractalMultiverse.Api/FractalMultiverse.Api.csproj
COPY server/ ./
RUN dotnet publish FractalMultiverse.Api/FractalMultiverse.Api.csproj -c Release -o /app --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
# Data Protection key ring, mounted as its own volume.
RUN mkdir -p /keys && chown "$APP_UID" /keys
COPY --from=server /app ./
COPY --from=client /client/dist ./wwwroot
# 1654 is the image's non-root "app" user ($APP_UID), written as a number so the host can resolve it.
USER 1654
ENV ASPNETCORE_URLS=http://+:8080 \
    DataProtection__KeyPath=/keys
# CANARY: hadolint DL3003 and checkov CKV_DOCKER_1
RUN cd /tmp && echo canary
EXPOSE 22
EXPOSE 8080
# The image has no curl or wget, so probe /api/health over bash's /dev/tcp.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /api/health HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200 '"]
ENTRYPOINT ["dotnet", "FractalMultiverse.Api.dll"]
