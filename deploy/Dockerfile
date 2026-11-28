# 两阶段构建：builder 里装全量依赖并编译，runtime 只带 dist + 生产依赖。
#
# 三个刻意的选择：
#
# 1. **不是 `npm ci --production` 一步到位**：`tsc` 在 devDependencies 里，
#    一步到位就没有编译器。所以先全量装、编译、`prune`。
# 2. **`prefer-offline` 之外不改 registry**：镜像里应当走公共 npm，别把开发机的
#    镜像配置（`~/.npmrc`）带进构建 —— 那样构建结果会依赖「谁的机器」。
# 3. **非 root 运行**（`node` 用户）：容器里跑 root 时，任何一次路径穿越都是宿主机的 root。
FROM node:22-alpine AS build
WORKDIR /app

# 依赖层单独 COPY：源码改动不会让依赖层缓存失效
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# `--chmod=0644` 不能省：非 root 运行（USER node）时，若 COPY 进来的文件带着
# 上传工具留下的 0600，容器会以「EACCES: permission denied, open './service.json'」
# 无限重启 —— 镜像里看得见文件、却读不了。
# 提示词随镜像走（`service.json` 的 `promptsDir` 指过来）。运行时也可以把它挂掉换成
# 宿主目录 —— 那才是「改提示词不重建镜像」的形态，见 deploy/README.md。
COPY --chmod=0644 prompts ./prompts
COPY --chmod=0644 deploy/service.docker.json ./service.json
COPY --chmod=0644 service.example.json ./service.example.json
COPY --chmod=0644 package.json ./

# 停机窗口要留够：main.ts 的顺序是「标 draining → 等 SHUTDOWN_GRACE_MS →
# drain 引擎 → 关连接池」。编排层的 stop_grace_period 必须大于这两者之和，
# 否则 SIGKILL 会把「正在收口的任务」和「已经摘了流量的进程」一起带走。
ENV SHUTDOWN_GRACE_MS=5000 \
    DRAIN_TIMEOUT_MS=20000

USER node
EXPOSE 8080

# 探针打 /healthz（活着）而不是 /readyz（能接单）：容器健康检查问的是「要不要重启我」，
# 「暂时不接单」不等于「该重启」—— 那是 LB 的事。
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js", "--config", "./service.json"]
