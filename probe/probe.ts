import * as s from "npm:mppx@0.24.2/server";
console.log(Object.keys(s));
console.log(typeof s.stripe, Object.keys(s.stripe as object));
console.log(String(s.stripe).slice(0, 600));
