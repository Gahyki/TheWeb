import { DELETE_CONFIRM } from "../../contract/registration.js";

/** Whether `typed` is the word Settings asks for before deleting the account, in any case and with spaces around it. */
export const confirmsDelete = (typed: string) => typed.trim().toLowerCase() === DELETE_CONFIRM;
