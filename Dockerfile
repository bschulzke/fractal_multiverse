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
USER $APP_UID
ENV ASPNETCORE_URLS=http://+:8080 \
    DataProtection__KeyPath=/keys
EXPOSE 8080
ENTRYPOINT ["dotnet", "FractalMultiverse.Api.dll"]
