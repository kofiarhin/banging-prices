// Route selected require() specifiers to in-memory stubs so modules load offline
// without installed dependencies.
const Module = require("module");

const stubRequire = (stubs) => {
  const original = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request];
    }
    return original.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = original;
  };
};

module.exports = { stubRequire };
