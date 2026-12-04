const { Router } = require('express');
const companyRoutes = require('../../modules/companies/routes');
const authRoutes = require('../../modules/auth/routes');
const employeeRoutes = require('../../modules/employees/routes');
const mastersRoutes = require('../../modules/masters/routes');
const expenseRoutes = require('../../modules/expenses/routes');
const channelExpenseRoutes = require('../../modules/expenses/channels/routes');
const customerRoutes = require('../../modules/customers/routes');
const saleRoutes = require('../../modules/sales/routes');
const salesChannelRoutes = require('../../modules/sales/channels/routes');
const dashboardRoutes = require('../../modules/dashboard/routes');
const productRoutes = require('../../modules/products/routes');
const permissionRoutes = require('../../modules/permissions/routes');
const uploadRoutes = require('../../modules/uploads/routes');
const supportRoutes = require('../../modules/support/routes');
const notificationRoutes = require('../../modules/notifications/routes');
const purchaseRoutes = require('../../modules/purchases/routes');
const inventoryRoutes = require('../../modules/inventory/routes');
const attendanceRoutes = require('../../modules/attendance/routes');
const meRoutes = require('../../modules/me/routes');
const employeePermissionRoutes = require('../../modules/employeePermissions/routes');
const payrollRoutes = require('../../modules/payroll/routes');
const asyncHandler = require('../../middleware/asyncHandler');
const session = require('../../middleware/session.middleware');
const roleMiddleware = require('../../middleware/role.middleware');
const requirePermission = require('../../middleware/permission.middleware');
const { error } = require('../../core/responses/apiResponse');

// Companies are managed by the superadmin; a company user may only read its own record.
function companyAccess(req, res, next) {
  if (req.auth.isSuperadmin) return next();
  const ownRecord = req.method === 'GET' && req.path.replace(/\/+$/, '') === `/${req.auth.companyId}`;
  return ownRecord ? next() : error(res, 'Only superadmin can access this', 403);
}

const router = Router();

// Public (login, refresh, password reset); its private routes check the token themselves.
router.use('/auth', authRoutes);

// Everything below needs a valid access token; identity and company come from it.
router.use(asyncHandler(session));

router.use('/companies', companyAccess, companyRoutes);
router.use('/employees', requirePermission('Employees'), employeeRoutes);
router.use(mastersRoutes);
// Per-channel expenses (Meesho...) before /expenses, whose /:id would take them.
router.use('/expenses/channels', requirePermission('Expenses'), channelExpenseRoutes);
router.use('/expenses', requirePermission('Expenses'), expenseRoutes);
router.use('/customers', requirePermission('Customers'), customerRoutes);
// Online channels (Meesho...) before /sales, whose /:id would take them.
router.use('/sales/channels', requirePermission('Sales'), salesChannelRoutes);
router.use('/sales', requirePermission('Sales'), saleRoutes);
router.use(dashboardRoutes);
router.use('/products', requirePermission('Products'), productRoutes);
router.use('/purchases', requirePermission('Purchases'), purchaseRoutes);
// Stock is part of a product, so inventory uses the Products permission.
router.use('/inventory', requirePermission('Products'), inventoryRoutes);
router.use('/attendance', requirePermission('Attendance'), attendanceRoutes);
// An employee login's own profile and attendance (see session.middleware).
router.use('/me', meRoutes);
// Company admins grant their employees modules (employee logins never reach it).
router.use('/employee-permissions', requirePermission('Employees'), employeePermissionRoutes);
// Salary generation is part of Employees.
router.use('/payroll', requirePermission('Employees'), payrollRoutes);
// Companies may read their own permissions; only superadmin changes them.
router.use('/permissions', (req, res, next) => (req.method === 'GET' ? next() : roleMiddleware(req, res, next)), permissionRoutes);
router.use('/uploads', uploadRoutes);
router.use(supportRoutes);
router.use(notificationRoutes);

module.exports = router;
