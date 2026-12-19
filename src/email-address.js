// Configuration, SMTP recipients and authorizations use one plain address.
// Display names, lists and quoted local parts are outside this format.
const MAILBOX = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function isMailboxAddress(value) {
  return typeof value === "string" && value.length <= 254
    && value.indexOf("@") <= 64 && !/\s/.test(value) && MAILBOX.test(value);
}
