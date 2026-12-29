#!/usr/bin/env bash
set -euo pipefail
mkdir -p ~/evidence-desk
cd ~/evidence-desk
umask 077
if [ ! -f runtime.env ]; then
  db_password=$(openssl rand -hex 32)
  {
    printf 'POSTGRES_PASSWORD=%s\n' "$db_password"
    printf 'DATABASE_URL=postgresql://evidence:%s@evidence-db:5432/evidence\n' "$db_password"
    printf 'SESSION_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'NODE_ENV=production\nPORT=8080\nAPP_URL=https://dm.swaragh.org.in\nWORKER_ENABLED=false\n'
  } >runtime.env
fi
POSTGRES_PASSWORD=$(sed -n 's/^POSTGRES_PASSWORD=//p' runtime.env)
: "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in runtime.env}"
image=${1:?Release image required}
sudo docker network inspect evidence >/dev/null 2>&1 || sudo docker network create evidence
sudo docker container inspect evidence-db >/dev/null 2>&1 || sudo docker run -d --name evidence-db --restart unless-stopped --network evidence -v evidence-pg:/var/lib/postgresql/data -e POSTGRES_USER=evidence -e POSTGRES_DB=evidence -e "POSTGRES_PASSWORD=$POSTGRES_PASSWORD" postgres:16-alpine
for attempt in $(seq 1 30); do
  if sudo docker exec evidence-db pg_isready -U evidence -d evidence >/dev/null; then break; fi
  sleep 2
done
previous_image=
if sudo docker container inspect evidence-app >/dev/null 2>&1; then
  previous_image=$(sudo docker inspect --format '{{.Config.Image}}' evidence-app)
  sudo docker stop evidence-app
  sudo docker rm evidence-app
fi
start_app() {
  sudo docker run -d --name evidence-app --restart unless-stopped --network evidence --env-file runtime.env "$1"
}
if start_app "$image"; then
  for attempt in $(seq 1 30); do
    health=$(sudo docker inspect --format '{{.State.Health.Status}}' evidence-app)
    if [ "$health" = healthy ]; then break; fi
    sleep 3
  done
else
  health=failed
fi
if [ "$health" != healthy ]; then
  sudo docker logs --tail 30 evidence-app || true
  sudo docker rm -f evidence-app || true
  if [ -n "$previous_image" ]; then
    start_app "$previous_image"
    sudo docker restart evidence-proxy || true
  fi
  exit 1
fi
printf 'dm.swaragh.org.in {\n    reverse_proxy evidence-app:8080\n}\n' >Caddyfile
chmod 644 Caddyfile
sudo docker container inspect evidence-proxy >/dev/null 2>&1 || sudo docker run -d --name evidence-proxy --restart unless-stopped --network evidence -p 80:80 -p 443:443 -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" -v evidence-caddy:/data -v evidence-caddy-config:/config caddy:2-alpine
sudo docker restart evidence-proxy
