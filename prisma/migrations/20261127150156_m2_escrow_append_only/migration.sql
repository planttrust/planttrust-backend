-- M2: Prevent duplicate escrow releases for the same progress report.
CREATE UNIQUE INDEX "escrow_state_transitions_escrowId_reportId_key"
ON "escrow_state_transitions" ("escrowId", "reportId");

-- M2: Make escrow transition history append-only.
CREATE OR REPLACE FUNCTION prevent_escrow_transition_modification()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION
        'Escrow state transitions are append-only. UPDATE and DELETE are not allowed.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER escrow_state_transitions_append_only
BEFORE UPDATE OR DELETE
ON "escrow_state_transitions"
FOR EACH ROW
EXECUTE FUNCTION prevent_escrow_transition_modification();