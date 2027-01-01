// YYYY-MM-DD in the browser's time zone. toISOString() is UTC: in WIB it turns local midnight
// into the day before, so a month ran from the last day of the previous one to a day short.
export const localDate = (d = new Date()) =>
  new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
