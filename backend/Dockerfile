# The api service's image. Build it from the repository root: docker build -f backend/Dockerfile .
# Every base is pinned by digest; Dependabot's docker updates move them.

# The gate's file: the landing (dist/index.html, the same page the web service serves at /sign-in).
# Only what the landing is built from is copied: Tailwind reads index.html and src/ alone (src/style.css).
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS spa
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY index.html tsconfig.json vercel.json vite.config.ts ./
COPY src ./src
RUN npx vite build
# An empty file the native stage waits for; empty, so it never changes that stage's cache key.
RUN touch /spa-built

# The server as a native executable. Dependency verification runs on every resolve. --static-nolibc
# links zlib in, since the runtime base has none; the builder has libz.a.
FROM ghcr.io/graalvm/native-image-community:25.0.2@sha256:0d936f32bb8acb5bc60c41b33e05f064d7a6aaf36b726538296c54949bd4a3c0 AS native
# The executable decodes the environment with the charset native-image ran under, whatever the
# locale at run time; C.UTF-8 is the builder's one UTF-8 locale.
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
# Starts after the spa stage, so native-image's peak memory is this stage's alone, as measured.
COPY --from=spa /spa-built /tmp/spa-built
WORKDIR /src
# The build's own files first, so the Gradle distribution and the plugins stay cached until one of them or the builder image
# changes. help's backend/.gradle holds the hashes it checked; it goes, so nativeCompile verifies every artifact again, as on main.
# help makes the build's first fetch from Maven Central, which fails now and then: three tries, and the step fails if all three fail.
# Gradle's plugin check drops why a fetch failed, so a failed try prints the HTTP status or I/O error lines its --info log keeps.
# The passing try prints them too, less its usual 404s, so a fetch that passed only on Gradle's retries shows.
COPY backend/gradlew backend/build.gradle.kts backend/settings.gradle.kts backend/gradle.properties ./backend/
COPY backend/gradle ./backend/gradle
RUN for attempt in 1 2 3; do \
      backend/gradlew -p backend --no-daemon --console=plain --info help > help.log 2>&1 && break; \
      sed -E -n -e '/Failed to get resource|Resource missing|I\/O exception|Exception in thread/p' -e '/^\* What went wrong:/,/^\* Try:/p' help.log | tail -n 40; \
      [ "$attempt" -lt 3 ] || exit 1; \
      echo "help failed (try $attempt of 3); trying again in 20 s"; \
      sleep 20; \
    done \
  && sed -E -n '/Failed to get resource|I\/O exception/p' help.log | tail -n 40 \
  && rm -rf backend/.gradle backend/build help.log
COPY contract ./contract
COPY db/migrations ./db/migrations
COPY backend ./backend
RUN backend/gradlew -p backend --no-daemon --console=plain nativeCompile \
  && mkdir /out \
  && cp backend/build/native/nativeCompile/theweb /out/ \
  && find backend/build/native/nativeCompile -maxdepth 1 -name '*.so' ! -name libawt_xawt.so -exec cp {} /out/ \;

FROM gcr.io/distroless/base-debian12:nonroot@sha256:7f0c72cd138b442ae0deeb69c08b1acf5525439ba251a49ad93c320a061567e5
WORKDIR /app
COPY --from=native /out/ /app/
COPY --from=spa /src/dist/index.html /app/dist/index.html
# The container's own interface; a local run publishes it on 127.0.0.1 only. The executable's charset is
# the native stage's; LANG is for anything else run here.
ENV HOST=0.0.0.0 PORT=8080 LANG=C.UTF-8
USER nonroot
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["/app/theweb", "health"]
ENTRYPOINT ["/app/theweb"]
CMD ["serve"]
