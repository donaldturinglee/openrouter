/** Setup bootstrap state returned by GET /api/setup. */
export interface SetupStatusVo {
  status: boolean;
  root_init: boolean;
  database_type: string;
}
