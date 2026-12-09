import { AdminOnly } from "../../AdminOnly";
import { BotPermissionBoard } from "../../BotPermissionBoard";

/** The personal build's own page: what every bot in this place may reach, one board for all of them. */
export function PermissionsPage() {
  return <AdminOnly><div data-settings-block="permission-board" className="contents"><BotPermissionBoard /></div></AdminOnly>;
}
