-- MySQL 8.0.17+. Run only in a new dedicated database, with stop-on-error enabled.
-- Prefer twig team db init, which checks for existing tables first.
CREATE TABLE team_meta (
  id INTEGER PRIMARY KEY CHECK (id=1),
  schema_version INTEGER NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_projects (
  project VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_members (
  `member` VARCHAR(64) PRIMARY KEY,
  token_hash VARCHAR(64) UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_grants (
  project VARCHAR(64) NOT NULL,
  `member` VARCHAR(64) NOT NULL,
  role VARCHAR(8) NOT NULL CHECK (role IN ('reader','editor')),
  PRIMARY KEY (`member`,project),
  FOREIGN KEY (project) REFERENCES team_projects(project),
  FOREIGN KEY (`member`) REFERENCES team_members(`member`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_records (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  file_id VARCHAR(36) NOT NULL UNIQUE,
  project VARCHAR(64) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  `key` VARCHAR(128) NOT NULL,
  revision BIGINT NOT NULL,
  content MEDIUMTEXT NOT NULL,
  author VARCHAR(64) NOT NULL,
  `createdAt` VARCHAR(24) NOT NULL,
  UNIQUE (project,kind,`key`,revision),
  FOREIGN KEY (project) REFERENCES team_projects(project),
  FOREIGN KEY (author) REFERENCES team_members(`member`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_recent ON team_records(project,id);

CREATE TABLE team_memories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  file_id VARCHAR(36) NOT NULL UNIQUE,
  project VARCHAR(64) NOT NULL,
  scope VARCHAR(8) NOT NULL CHECK (scope IN ('project','feature','personal')),
  feature VARCHAR(128) NOT NULL,
  CHECK ((scope='feature') = (feature<>'')),
  `key` VARCHAR(128) NOT NULL,
  revision BIGINT NOT NULL,
  content MEDIUMTEXT NOT NULL,
  source MEDIUMTEXT NOT NULL,
  author VARCHAR(64) NOT NULL,
  owner VARCHAR(64) GENERATED ALWAYS AS (CASE WHEN scope='personal' THEN author ELSE '' END) STORED,
  `createdAt` VARCHAR(24) NOT NULL,
  `expiresAt` VARCHAR(24),
  reason MEDIUMTEXT,
  invalidated INTEGER NOT NULL CHECK (invalidated IN (0,1)),
  UNIQUE (project,scope,feature,owner,`key`,revision),
  FOREIGN KEY (project) REFERENCES team_projects(project),
  FOREIGN KEY (author) REFERENCES team_members(`member`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_memory_recent ON team_memories(project,id);

CREATE TABLE team_task_events (
  project VARCHAR(64) NOT NULL,
  `cursor` BIGINT NOT NULL,
  file_id VARCHAR(36) NOT NULL UNIQUE,
  `key` VARCHAR(128) NOT NULL,
  revision BIGINT NOT NULL,
  event MEDIUMTEXT NOT NULL,
  PRIMARY KEY (project,`cursor`),
  UNIQUE (project,`key`,revision),
  FOREIGN KEY (project) REFERENCES team_projects(project)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_tasks (
  project VARCHAR(64) NOT NULL,
  `key` VARCHAR(128) NOT NULL,
  `cursor` BIGINT NOT NULL,
  done INTEGER NOT NULL CHECK (done IN (0,1)),
  assignee VARCHAR(64),
  lease_hash VARCHAR(64),
  PRIMARY KEY (project,`key`),
  FOREIGN KEY (assignee) REFERENCES team_members(`member`),
  FOREIGN KEY (project,`cursor`) REFERENCES team_task_events(project,`cursor`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_tasks_recent ON team_tasks(project,`cursor`);
CREATE INDEX team_tasks_assigned ON team_tasks(assignee,project,`cursor`);

CREATE TABLE team_task_dependencies (
  project VARCHAR(64) NOT NULL,
  `key` VARCHAR(128) NOT NULL,
  dependency VARCHAR(128) NOT NULL,
  PRIMARY KEY (project,`key`,dependency),
  FOREIGN KEY (project,`key`) REFERENCES team_tasks(project,`key`),
  FOREIGN KEY (project,dependency) REFERENCES team_tasks(project,`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_task_dependents ON team_task_dependencies(project,dependency,`key`);

CREATE TABLE team_invitations (
  rowid BIGINT AUTO_INCREMENT PRIMARY KEY,
  id VARCHAR(36) NOT NULL UNIQUE,
  code_hash VARCHAR(64) NOT NULL UNIQUE,
  project VARCHAR(64) NOT NULL,
  `member` VARCHAR(64) NOT NULL,
  role VARCHAR(8) NOT NULL CHECK (role IN ('reader','editor')),
  `expiresAt` VARCHAR(24) NOT NULL,
  FOREIGN KEY (project) REFERENCES team_projects(project)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_invite_member ON team_invitations(`member`,`expiresAt`);

CREATE TABLE team_invitation_events (
  file_id VARCHAR(36) PRIMARY KEY,
  invitation VARCHAR(36) NOT NULL,
  action VARCHAR(8) NOT NULL CHECK (action IN ('create','redeem','revoke')),
  terminal INTEGER GENERATED ALWAYS AS (CASE WHEN action<>'create' THEN 1 ELSE NULL END) STORED,
  `createdAt` VARCHAR(24) NOT NULL,
  UNIQUE (invitation,terminal),
  FOREIGN KEY (invitation) REFERENCES team_invitations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_admin (
  id INTEGER PRIMARY KEY CHECK (id=1),
  token_hash VARCHAR(64)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE team_audit (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  file_id VARCHAR(36) NOT NULL UNIQUE,
  `createdAt` VARCHAR(24) NOT NULL,
  actor VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  project VARCHAR(64),
  target MEDIUMTEXT,
  role VARCHAR(8),
  revision BIGINT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_audit_project ON team_audit(project,id);
CREATE INDEX team_audit_actor ON team_audit(actor,id);
CREATE INDEX team_audit_filter ON team_audit(project,actor,id);

CREATE TABLE team_changes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  project VARCHAR(64) NOT NULL,
  `cursor` VARCHAR(32) NOT NULL UNIQUE,
  record_id BIGINT,
  memory_id BIGINT,
  task_cursor BIGINT,
  FOREIGN KEY (project) REFERENCES team_projects(project),
  FOREIGN KEY (record_id) REFERENCES team_records(id),
  FOREIGN KEY (memory_id) REFERENCES team_memories(id),
  FOREIGN KEY (project,task_cursor) REFERENCES team_task_events(project,`cursor`),
  CHECK ((record_id IS NOT NULL)+(memory_id IS NOT NULL)+(task_cursor IS NOT NULL)=1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
CREATE INDEX team_changes_recent ON team_changes(project,id);

CREATE TABLE team_integrations (
  id VARCHAR(128) PRIMARY KEY,
  payload MEDIUMTEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- Only mark the schema usable after all tables and indexes exist.
INSERT INTO team_meta(id,schema_version) VALUES (1,2);
