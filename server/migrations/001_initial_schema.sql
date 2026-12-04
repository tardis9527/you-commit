CREATE TABLE IF NOT EXISTS {{schema}}.keys (
  key varchar(20) PRIMARY KEY,
  machine_id varchar(255),
  total integer NOT NULL,
  used integer NOT NULL DEFAULT 0,
  created_at timestamp without time zone NOT NULL DEFAULT now(),
  activated_at timestamp with time zone
);

CREATE TABLE IF NOT EXISTS {{schema}}.ai_channels (
  id serial PRIMARY KEY,
  name varchar(50) NOT NULL,
  base_url varchar(255) NOT NULL,
  api_key varchar(255) NOT NULL,
  model varchar(100) NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  created_at timestamp without time zone NOT NULL DEFAULT now()
);
