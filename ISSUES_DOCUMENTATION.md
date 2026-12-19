# SoroTags Issues Documentation

This document provides comprehensive documentation for 4 identified issues in the SoroTags codebase.

---

## Issue #103: Export contract error types from packages/types/src/index.ts

**File:** `packages/types/src/index.ts`  
**Status:** ❌ Contract error types not exported  
**Priority:** High  
**Related Issue:** https://github.com/jeffy005/SoroTags/issues/103

### Problem Summary
The TypeScript bindings in `packages/types/src/index.ts` export the contract's function signatures but **not its error enum variants**. This forces frontend code to use `as any` casts when handling contract errors, eliminating type safety.

### Impact
- Frontend cannot type-check contract errors
- Developers use `as any` casts throughout the dashboard
- Runtime errors from incorrect error handling
- Poor developer experience and reduced code quality

### Scope of Work

#### 1. Add error type exports to `packages/types/src/index.ts`
```typescript
// Export error types from contract ABI
export type ContractError = 
  | { tag: 'InvalidInput'; values: readonly [string] }
  | { tag: 'Unauthorized'; values: readonly [] }
  | { tag: 'NotFound'; values: readonly [string] }
  | { tag: 'AlreadyExists'; values: readonly [] }
  | { tag: 'InsufficientBalance'; values: readonly [bigint] }
  | { tag: 'ContractError'; values: readonly [string] };

// Type guard helper
export function isContractError(error: unknown): error is ContractError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'tag' in error &&
    'values' in error
  );
}
```

#### 2. Export a ContractError union type
Create a discriminated union covering all error variants from the contract ABI.

#### 3. Update `npm run generate:bindings`
If the bindings generator supports error types, update the script to include them in regeneration.

#### 4. Add TypeScript compile check
```typescript
// In packages/types/src/__tests__/error-types.test.ts
import { ContractError, isContractError } from '../index';

describe('ContractError types', () => {
  it('should export ContractError type', () => {
    const error: ContractError = {
      tag: 'Unauthorized',
      values: [],
    };
    expect(error.tag).toBe('Unauthorized');
  });

  it('should validate error with type guard', () => {
    const error = { tag: 'NotFound', values: ['user-123'] };
    expect(isContractError(error)).toBe(true);
  });

  it('should reject invalid error shapes', () => {
    expect(isContractError(null)).toBe(false);
    expect(isContractError({ tag: 'InvalidError' })).toBe(false);
  });
});
```

### Out of Scope
- Changes to the contract error definitions (contract code remains unchanged)
- Frontend error handling implementation (separate PR)

### Acceptance Criteria
- [ ] `ContractError` union type exported from `packages/types/src/index.ts`
- [ ] All error variants from contract ABI are included
- [ ] Type guard helper `isContractError` is exported
- [ ] TypeScript compile check passes
- [ ] No `as any` casts needed in frontend error handling
- [ ] Documentation updated with error type usage examples

### Implementation Example

**Before (in frontend code):**
```typescript
try {
  await contract.createTag(params);
} catch (error: any) {
  // No type safety - must use 'any'
  if (error.tag === 'Unauthorized') {
    console.error('Not authorized');
  }
}
```

**After (with exported types):**
```typescript
import { ContractError, isContractError } from '@sorotags/types';

try {
  await contract.createTag(params);
} catch (error: unknown) {
  if (isContractError(error)) {
    // Full type safety with discriminated union
    switch (error.tag) {
      case 'Unauthorized':
        showError('You are not authorized');
        break;
      case 'NotFound':
        showError(`Resource not found: ${error.values[0]}`);
        break;
      case 'InsufficientBalance':
        showError(`Insufficient balance: ${error.values[0]}`);
        break;
    }
  }
}
```

---

## Issue #104: Add JSDoc comments to src/routes/v1/ route handlers

**Files:** `src/routes/v1/*.js`  
**Status:** ❌ No inline documentation  
**Priority:** Medium  
**Related Issue:** https://github.com/jeffy005/SoroTags/issues/104

### Problem Summary
Route handlers in `src/routes/v1/` contain **no JSDoc comments**. Contributors must trace through the entire middleware stack to understand endpoint logic, auth requirements, and request/response shapes.

### Impact
- Poor developer experience for contributors
- Difficult to understand API without reading code
- No inline documentation for maintenance
- Harder to onboard new developers

### Scope of Work

#### 1. Add JSDoc comments to every handler in `src/routes/v1/`

Document `@route`, `@access`, `@param`, and `@returns` for each handler.

**Example:**
```javascript
/**
 * Create a new tag
 * 
 * @route POST /api/v1/tags
 * @access Private - Requires JWT authentication
 * @param {Object} req.body - Tag creation data
 * @param {string} req.body.name - Tag name (required, 3-50 chars)
 * @param {string} req.body.description - Tag description (optional, max 500 chars)
 * @param {string} req.body.category - Tag category (required)
 * @returns {Object} 201 - Created tag object
 * @returns {Object} 400 - Validation error
 * @returns {Object} 401 - Unauthorized
 * @returns {Object} 409 - Tag already exists
 * 
 * @example
 * // Request body
 * {
 *   "name": "defi",
 *   "description": "Decentralized Finance",
 *   "category": "blockchain"
 * }
 * 
 * @example
 * // Response (201)
 * {
 *   "success": true,
 *   "data": {
 *     "id": "tag-123",
 *     "name": "defi",
 *     "description": "Decentralized Finance",
 *     "category": "blockchain",
 *     "createdAt": "2026-12-19T10:00:00Z"
 *   }
 * }
 */
router.post('/tags', authenticate, validate(createTagSchema), async (req, res) => {
  // Handler implementation
});
```

#### 2. Ensure consistency with README endpoint reference
All JSDoc comments must match the API documentation in README.md.

#### 3. Run CI docs spellcheck
Verify spelling in all added comments.

### Template for Route Documentation

```javascript
/**
 * [Brief description of what the endpoint does]
 * 
 * @route [METHOD] [PATH]
 * @access [Public|Private|Admin] - [Auth details]
 * @param {Type} paramName - Description
 * @query {Type} queryName - Description (optional)
 * @body {Type} bodyField - Description
 * @returns {Type} statusCode - Description
 * 
 * @example
 * // Request example
 * 
 * @example
 * // Response example
 */
```

### Routes to Document

Based on common REST API structure, document these route files:
- `src/routes/v1/tags.js` - Tag CRUD operations
- `src/routes/v1/users.js` - User management
- `src/routes/v1/auth.js` - Authentication
- `src/routes/v1/payments.js` - Payment processing
- Any other route files in `src/routes/v1/`

### Out of Scope
- Generating OpenAPI spec from JSDoc (separate issue)
- Adding comments to middleware files (separate scope)

### Acceptance Criteria
- [ ] All route handlers have JSDoc comments
- [ ] Comments include `@route`, `@access`, `@param`, `@returns`
- [ ] Request/response examples provided where helpful
- [ ] Comments match README API documentation
- [ ] CI spellcheck passes on all comments
- [ ] No discrepancies between docs and actual implementation

---

## Issue #105: Memoize expensive derived state calculations in Dashboard.jsx

**File:** `payment-dashboard/Dashboard.jsx`  
**Status:** ❌ No memoization  
**Priority:** Medium (Performance)  
**Related Issue:** https://github.com/jeffy005/SoroTags/issues/105

### Problem Summary
`Dashboard.jsx` computes several expensive derived values (transaction totals, balance summaries) on **every render** without memoization. When parent state updates (wallet reconnect, network change), these calculations run unnecessarily.

### Impact
- Unnecessary re-calculations on every render
- Slower UI responsiveness
- Wasted CPU cycles
- Poor user experience during wallet interactions

### Scope of Work

#### 1. Identify all derived state calculations in Dashboard.jsx

Look for calculations like:
```javascript
// These run on EVERY render
const totalRevenue = transactions.reduce((sum, tx) => sum + tx.amount, 0);
const averageTransaction = totalRevenue / transactions.length;
const topTags = tags.sort((a, b) => b.usage - a.usage).slice(0, 10);
const balanceSummary = calculateBalanceSummary(walletData);
```

#### 2. Wrap each with `useMemo` with correct dependency array

```javascript
import { useMemo } from 'react';

const totalRevenue = useMemo(() => {
  return transactions.reduce((sum, tx) => sum + tx.amount, 0);
}, [transactions]); // Only recalculate when transactions change

const averageTransaction = useMemo(() => {
  if (transactions.length === 0) return 0;
  return totalRevenue / transactions.length;
}, [totalRevenue, transactions.length]);

const topTags = useMemo(() => {
  return tags
    .sort((a, b) => b.usage - a.usage)
    .slice(0, 10);
}, [tags]);

const balanceSummary = useMemo(() => {
  return calculateBalanceSummary(walletData);
}, [walletData]);
```

#### 3. Add test asserting calculations don't rerun unnecessarily

```javascript
import { render, screen } from '@testing-library/react';
import { Dashboard } from './Dashboard';

describe('Dashboard memoization', () => {
  it('should not recalculate derived values when unrelated state changes', () => {
    const calculateSpy = jest.fn();
    const mockCalculate = (...args) => {
      calculateSpy();
      return calculateBalanceSummary(...args);
    };

    const { rerender } = render(
      <Dashboard 
        transactions={mockTransactions}
        walletData={mockWalletData}
        calculateBalance={mockCalculate}
      />
    );

    // Initial render calls calculation
    expect(calculateSpy).toHaveBeenCalledTimes(1);

    // Update unrelated state (e.g., theme)
    rerender(
      <Dashboard 
        transactions={mockTransactions} // Same data
        walletData={mockWalletData} // Same data
        calculateBalance={mockCalculate}
        theme="dark" // Changed unrelated prop
      />
    );

    // Should NOT recalculate
    expect(calculateSpy).toHaveBeenCalledTimes(1);
  });

  it('should recalculate when dependency changes', () => {
    const calculateSpy = jest.fn();
    
    const { rerender } = render(
      <Dashboard transactions={mockTransactions} />
    );

    // Change transactions
    rerender(
      <Dashboard transactions={[...mockTransactions, newTransaction]} />
    );

    // Should recalculate
    expect(calculateSpy).toHaveBeenCalledTimes(2);
  });
});
```

#### 4. Profile with React DevTools

Use React DevTools Profiler to confirm:
- Reduced component render time
- No unnecessary recalculations
- Improved performance during wallet reconnects

### Out of Scope
- Splitting `Dashboard.jsx` into sub-components (separate refactor)
- Backend changes (this is frontend-only)

### Acceptance Criteria
- [ ] All derived calculations wrapped in `useMemo`
- [ ] Correct dependency arrays for each `useMemo`
- [ ] Test confirms calculations don't rerun on unrelated state changes
- [ ] React DevTools profiler shows improved render performance
- [ ] No performance regression in normal usage
- [ ] Documentation comment explains what each memo optimizes

### Common Calculations to Memoize

Look for these patterns:
```javascript
// Array operations
const filtered = data.filter(...);
const sorted = data.sort(...);
const mapped = data.map(...);
const reduced = data.reduce(...);

// Complex calculations
const summary = calculateSummary(data);
const totals = calculateTotals(transactions);
const statistics = computeStatistics(metrics);

// Data transformations
const formatted = formatCurrency(amount);
const parsed = parseTransactions(rawData);
```

---

## Issue #106: Handle negative total values in src/pagination.js

**File:** `src/pagination.js`  
**Status:** ❌ No validation  
**Priority:** High (Data Integrity)  
**Related Issue:** https://github.com/jeffy005/SoroTags/issues/106

### Problem Summary
If a Prisma `count()` query returns an unexpected value (e.g., due to deleted-record race condition), the pagination helper can produce **negative total values**, resulting in `totalPages: -1` and confusing the client.

### Impact
- Client receives invalid pagination data (`totalPages: -1`)
- Frontend pagination UI breaks
- Poor user experience
- Potential security concern (exposing internal errors)

### Scope of Work

#### 1. Add clamping in src/pagination.js

```javascript
/**
 * Calculate pagination metadata
 * @param {number} total - Total number of records
 * @param {number} page - Current page number
 * @param {number} limit - Records per page
 * @returns {Object} Pagination metadata
 */
function calculatePagination(total, page, limit) {
  // Clamp total to minimum of 0
  const rawTotal = total;
  total = Math.max(0, total);

  // Log warning if total was negative
  if (rawTotal < 0) {
    console.warn(
      `[Pagination] Negative total received: ${rawTotal}. ` +
      `This may indicate a race condition or database issue. ` +
      `Clamping to 0.`
    );
  }

  const totalPages = Math.ceil(total / limit);
  const hasNextPage = page < totalPages;
  const hasPrevPage = page > 1;

  return {
    total,
    totalPages,
    currentPage: page,
    limit,
    hasNextPage,
    hasPrevPage,
  };
}

module.exports = { calculatePagination };
```

#### 2. Add test with negative input

```javascript
// In src/__tests__/pagination.test.js
const { calculatePagination } = require('../pagination');

describe('calculatePagination', () => {
  it('should clamp negative total to 0', () => {
    const result = calculatePagination(-10, 1, 10);

    expect(result.total).toBe(0);
    expect(result.totalPages).toBe(0);
    expect(result.hasNextPage).toBe(false);
    expect(result.hasPrevPage).toBe(false);
  });

  it('should log warning for negative total', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

    calculatePagination(-5, 1, 10);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Negative total received: -5')
    );

    warnSpy.mockRestore();
  });

  it('should handle normal positive totals', () => {
    const result = calculatePagination(100, 1, 10);

    expect(result.total).toBe(100);
    expect(result.totalPages).toBe(10);
  });

  it('should handle zero total', () => {
    const result = calculatePagination(0, 1, 10);

    expect(result.total).toBe(0);
    expect(result.totalPages).toBe(0);
  });
});
```

#### 3. Audit all paginated endpoints

Ensure they use the shared helper:

```javascript
// Search for pagination usage
// src/routes/v1/tags.js
router.get('/tags', async (req, res) => {
  const { page = 1, limit = 10 } = req.query;
  
  const total = await prisma.tag.count();
  const tags = await prisma.tag.findMany({
    skip: (page - 1) * limit,
    take: limit,
  });

  // Use shared pagination helper
  const pagination = calculatePagination(total, page, limit);

  res.json({
    success: true,
    data: tags,
    pagination,
  });
});
```

**Check these endpoints:**
- `/api/v1/tags` (GET)
- `/api/v1/users` (GET)
- `/api/v1/transactions` (GET)
- `/api/v1/payments` (GET)
- Any other endpoints returning paginated data

#### 4. Add additional validation

```javascript
function calculatePagination(total, page, limit) {
  // Validate inputs
  if (typeof total !== 'number' || isNaN(total)) {
    console.error('[Pagination] Invalid total:', total);
    total = 0;
  }

  if (typeof page !== 'number' || isNaN(page) || page < 1) {
    console.warn('[Pagination] Invalid page:', page);
    page = 1;
  }

  if (typeof limit !== 'number' || isNaN(limit) || limit < 1) {
    console.warn('[Pagination] Invalid limit:', limit);
    limit = 10;
  }

  // Clamp total to minimum of 0
  total = Math.max(0, total);
  
  // ... rest of function
}
```

### Out of Scope
- Fixing the underlying race condition (requires deeper database analysis)
- Changing the pagination algorithm (only adding validation)

### Acceptance Criteria
- [ ] `total` is clamped to minimum 0 before computing `totalPages`
- [ ] Warning logged when negative total detected
- [ ] Test confirms clamped output for negative input
- [ ] All paginated endpoints audited and use shared helper
- [ ] No endpoints can return `totalPages: -1`
- [ ] Input validation for page and limit parameters
- [ ] Documentation updated with pagination helper usage

### Edge Cases to Handle

```javascript
// Test these scenarios
calculatePagination(-10, 1, 10);   // Negative total
calculatePagination(null, 1, 10);  // Null total
calculatePagination(undefined, 1, 10); // Undefined total
calculatePagination(NaN, 1, 10);   // NaN total
calculatePagination(100, -1, 10);  // Negative page
calculatePagination(100, 1, 0);    // Zero limit
calculatePagination(100, 1, -5);   // Negative limit
```

---

## Priority and Impact Summary

| Issue | Priority | Impact | Effort |
|-------|----------|--------|--------|
| #103 Contract Error Types | High | Type safety, DX | Medium |
| #104 JSDoc Documentation | Medium | Developer onboarding | Medium |
| #105 Dashboard Memoization | Medium | Performance | Low |
| #106 Pagination Validation | High | Data integrity | Low |

---

## Implementation Order Recommendation

1. **#106 Pagination** (High priority, low effort) - Quick win for data integrity
2. **#103 Error Types** (High priority, medium effort) - Important for type safety
3. **#105 Memoization** (Medium priority, low effort) - Performance improvement
4. **#104 JSDoc** (Medium priority, medium effort) - Documentation improvement

---

## Related Documentation

- [React Hooks - useMemo](https://react.dev/reference/react/useMemo)
- [JSDoc Documentation](https://jsdoc.app/)
- [TypeScript Discriminated Unions](https://www.typescriptlang.org/docs/handbook/2/narrowing.html#discriminated-unions)
- [Prisma Count](https://www.prisma.io/docs/reference/api-reference/prisma-client-reference#count)

---

**Last Updated:** December 19, 2026  
**Maintained By:** SoroTags Development Team
