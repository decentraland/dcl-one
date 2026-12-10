CREATE TABLE IF NOT EXISTS social.pulse_world_password_admissions (
    world_name text NOT NULL REFERENCES worlds.worlds(name) ON DELETE CASCADE,
    wallet text NOT NULL,
    session text NOT NULL,
    authorized_at timestamp without time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    PRIMARY KEY (world_name, wallet, session)
);
CREATE INDEX IF NOT EXISTS pulse_world_password_admissions_expiry_idx
    ON social.pulse_world_password_admissions (expires_at);
