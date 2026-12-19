'use strict';

const { AsyncLocalStorage } = require('async_hooks');

// Holds per-request data for the lifetime of the async work a request starts,
// so the logger can tag records without every call site passing an ID around.
const requestContext = new AsyncLocalStorage();

const runWithTraceId = (traceId, callback) => requestContext.run({ traceId }, callback);

const getTraceId = () => requestContext.getStore()?.traceId;

module.exports = { runWithTraceId, getTraceId };
