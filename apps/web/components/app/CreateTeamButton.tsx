"use client";

/** "Create a team" button: opens the new team dialog on the personal account's page. */
import { useState } from "react";
import { CreateTeamDialog } from "./CreateTeamDialog";

export function CreateTeamButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn btn--dark btn--small" onClick={() => setOpen(true)}>
        Create a team
      </button>
      <CreateTeamDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}
