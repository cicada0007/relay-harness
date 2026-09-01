import { complete, getModel } from "@relay/ai";

const model = getModel("google", "gemini-2.5-flash");
console.log(model.id, typeof complete);
