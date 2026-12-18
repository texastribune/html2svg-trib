# Texas Tribune build: the prebuilt html2svg Chromium runtime, plus this repo's
# TypeScript (SVG cleanup for Illustrator). No Chromium compile needed.
#
#   docker build -t html2svg-trib .
#
# Then run it with:
#   docker run --rm html2svg-trib <url> > graphic.svg

# Compile on the build machine's own architecture (fast, no emulation).
FROM --platform=$BUILDPLATFORM node:18 AS js

WORKDIR /app
COPY package.json yarn.lock tsconfig.json /app/
RUN yarn --frozen-lockfile --ignore-scripts
COPY src /app/src
RUN yarn tsc -b

# The base image is published for linux/amd64 and linux/arm64.
FROM fathyb/html2svg

COPY --from=js /app/build/*.js /app/build/
