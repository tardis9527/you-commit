# YouCommit 生产部署与恢复

## 首次启用新版部署脚本

新版从 `.env.production` 读取生产配置。旧版 Compose 使用 `.env`。如果新数据库连接已经写入 `.env`，请保留旧生产配置的受控副本，将确认过的值放入 `.env.production`。生产环境文件权限建议设为 `600`，文件不要提交 Git。

```dotenv
DATABASE_URL=postgresql://youcommit:填写实际凭据@数据库主机:5432/数据库名
DB_SCHEMA=public
DB_SYNCHRONIZE=false
DATA_CLEANUP_ENABLED=false
SERVER_PORT=19728
```

生产 Compose 在容器内固定使用 `NODE_ENV=production` 和端口 `19728`。`SERVER_PORT` 控制宿主机映射端口，反向代理继续指向该端口。`DB_SCHEMA` 默认为 `public`。连接账号需要数据库连接、目标 schema 的使用权限，以及建立迁移账本和业务表所需的权限。schema 不存在时还需要在目标数据库创建 schema 的权限。托管 PostgreSQL 需要 SSL 时，请在 `DATABASE_URL` 中提供服务方要求的连接选项。

执行前核对当前生产容器使用的 Compose 项目名、端口、目标数据库和 schema。默认项目名取本地仓库目录名。原容器使用自定义项目名时，部署应通过 `YOUCOMMIT_PROJECT_NAME` 使用同一个值。需要 Linux、Bash、Git、Docker、Docker Compose v2、`curl`、`flock` 与 `sha256sum`。Compose 必须支持 `config --no-env-resolution` 与 `up --wait-timeout`。生产 checkout 必须干净，当前分支必须有 upstream 并可快进。

应用现有数据库上的结构变更前，先确认生产备份可恢复，核对待执行迁移。首次建表时也应保留原库备份和旧镜像。如果换库后需要继续使用原来的服务密钥、剩余额度和 AI 渠道，先按运维流程将旧库数据恢复或迁移到新库，再切换应用。初始化脚本只建表和写入迁移账本，空库中的业务表初始为空。恢复到新库时，若一并恢复迁移账本，请核对它与部署版本一致。

生产服务器检出包含本次改动的版本后，在仓库根目录执行：

```bash
./scripts/deploy.sh
```

## 部署顺序

1. 检查环境文件、Compose、Git 和上一版恢复配置，获取部署锁并快进更新代码。
2. 构建带唯一标签的 API 镜像。运行独立的 `node dist/database/migrate.js --plan` 查看待执行迁移，然后用同一份生产环境执行迁移。对于已存在且结构匹配的初始业务表，建立 `001_initial_schema.sql` 的基线记录并保留数据。
3. 执行 `node dist/database/migrate.js --check`，在只读事务中校验账本、表结构和查询权限。迁移采用 PostgreSQL advisory lock，按文件名顺序在同一事务执行 SQL 并写入 SHA-256 账本。未知迁移、顺序缺口或校验和变化会停止部署。当前外部迁移 allowlist 为空。
4. 写入不含环境文件内容的 Compose 快照，切换 API 容器并等待健康状态。通过宿主机映射端口验证 `/api/health` 和缺少凭据的 `/api/quota`。后者应返回 HTTP 400。项目只有 API 服务。
5. 保存 `.deploy/active.compose.json`、`.deploy/active.version` 以及上一版的对应文件。`.deploy/active.release` 指向最近通过检查的版本标签，完整快照保存在 `.deploy/releases/<标签>/`。这些文件包含镜像、环境文件路径和环境文件校验和，不含凭据。

迁移文件放在 `server/migrations/`，使用连续的 `001_*.sql`、`002_*.sql` 等编号。先写新文件，再测试升级和恢复场景。已执行文件的内容应保持不变。用 `{{schema}}` 代替 schema 名，由运行器引用标识符。涉及结构变更的发布需同时验证旧版本 API 能使用升级后的数据库，因为容器回退时不会回退数据库结构。

## 正式更换数据库或其他生产配置

成功发布后，部署脚本通过上一版环境文件还原容器。保留旧配置文件内容，创建一份独立的新生产配置，例如 `.env.production.next`。准备好目标库和数据后运行：

```bash
YOUCOMMIT_ENV_FILE=.env.production.next ./scripts/deploy.sh
```

之后在该配置的后续部署继续传入同一路径。环境文件在部署过程中应保持一致。

## 恢复

- **构建或迁移失败**。旧容器继续运行。根据输出的失败阶段核对连接、SSL、权限、迁移校验和或镜像构建。迁移 SQL 或表结构校验失败会回滚该次数据库事务。
- **切换后检查失败**。脚本用最近一次成功快照和原环境文件恢复 API，并再次验证健康和无凭据接口。失败版本的镜像和快照保留在服务器。
- **首次使用新版脚本或自动恢复失败**。首次运行前记录旧容器对应的镜像、本地旧 Compose 配置、项目名、端口及受控环境文件。已有成功快照时，可用 `.deploy/active.release` 找到恢复版本。首次运行且没有成功快照时，使用预先保留的旧配置和镜像恢复，再检查 `/api/health` 或旧版本原有探针及 `/api/quota`。不要清理旧镜像或旧库数据。

已有成功快照时，可以在生产仓库根目录手动恢复对应容器。若故障同时影响数据库，按备份和数据库变更方案单独处理。

```bash
release=$(cat .deploy/active.release)
snapshot=".deploy/releases/$release/compose.json"
project=$(cat ".deploy/releases/$release/project")
docker compose --project-directory "$PWD" -p "$project" --env-file /dev/null \
  -f "$snapshot" up -d --no-build --wait --wait-timeout 90 api
```
