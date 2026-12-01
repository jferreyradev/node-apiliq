const { simpleExecute, getConnection } = require('../services/database');

/**
 * Controlador de Administración RBAC (Roles, Menús, Permisos y Asignación de Usuarios)
 * Tabla Roles: US_SUELDO.SG_ROLES (IDROL, DESCRIPCION)
 * Tabla Menús: US_SUELDO.SG_MENU (IDMENU, DESCRIPCION, PATH)
 * Tabla Relación: US_SUELDO.SG_ROLES_MENU (IDROL, IDMENU)
 * Tabla Usuarios: US_SUELDO.SG_USUARIO (IDUS, DNI, USUARIO, MAIL, IDESTADOUS, ROL, APP)
 */

/**
 * GET /api/admin/rbac/data
 * Devuelve todo el estado del sistema RBAC en una única llamada eficiente
 */
async function getRbacData(req, res, next) {
    try {
        const [rolesRes, menusRes, roleMenusRes, usersRes] = await Promise.all([
            simpleExecute('SELECT IDROL, DESCRIPCION FROM US_SUELDO.SG_ROLES ORDER BY IDROL ASC'),
            simpleExecute('SELECT IDMENU, DESCRIPCION, PATH FROM US_SUELDO.SG_MENU ORDER BY IDMENU ASC'),
            simpleExecute('SELECT IDROL, IDMENU FROM US_SUELDO.SG_ROLES_MENU ORDER BY IDROL, IDMENU'),
            simpleExecute('SELECT IDUS, DNI, USUARIO, MAIL, IDESTADOUS, ROL, APP FROM US_SUELDO.SG_USUARIO ORDER BY USUARIO ASC')
        ]);

        const roles = (rolesRes.rows || []).map(r => ({
            ...r,
            IDROL: Number(r.IDROL),
            DESCRIPCION: typeof r.DESCRIPCION === 'string' ? r.DESCRIPCION.trim() : r.DESCRIPCION
        }));

        const menus = (menusRes.rows || []).map(m => ({
            ...m,
            IDMENU: Number(m.IDMENU),
            DESCRIPCION: typeof m.DESCRIPCION === 'string' ? m.DESCRIPCION.trim() : m.DESCRIPCION,
            PATH: typeof m.PATH === 'string' ? m.PATH.trim() : m.PATH
        }));

        const roleMenus = (roleMenusRes.rows || []).map(rm => ({
            ...rm,
            IDROL: Number(rm.IDROL),
            IDMENU: Number(rm.IDMENU)
        }));

        return res.status(200).json({
            roles,
            menus,
            roleMenus,
            users: usersRes.rows || []
        });
    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/admin/rbac/roles
 * Crea un nuevo rol
 */
async function createRole(req, res, next) {
    try {
        const { descripcion } = req.body;
        let idRol = req.body.idRol !== undefined ? parseInt(req.body.idRol, 10) : null;

        if (!descripcion || !descripcion.trim()) {
            return res.status(400).json({ error: 'La descripción del rol es obligatoria' });
        }

        if (idRol === null || isNaN(idRol)) {
            const nextRes = await simpleExecute('SELECT COALESCE(MAX(IDROL), 0) + 1 AS NEXTID FROM US_SUELDO.SG_ROLES');
            idRol = nextRes.rows[0].NEXTID;
        }

        await simpleExecute(
            'INSERT INTO US_SUELDO.SG_ROLES (IDROL, DESCRIPCION) VALUES (:idRol, :descripcion)',
            { idRol, descripcion: descripcion.trim() }
        );

        return res.status(201).json({
            message: 'Rol creado exitosamente',
            role: { IDROL: idRol, DESCRIPCION: descripcion.trim() }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * PUT /api/admin/rbac/roles/:id
 * Actualiza la descripción de un rol
 */
async function updateRole(req, res, next) {
    try {
        const idRol = parseInt(req.params.id, 10);
        const { descripcion } = req.body;

        if (isNaN(idRol)) {
            return res.status(400).json({ error: 'ID de rol inválido' });
        }
        if (!descripcion || !descripcion.trim()) {
            return res.status(400).json({ error: 'La descripción es obligatoria' });
        }

        const result = await simpleExecute(
            'UPDATE US_SUELDO.SG_ROLES SET DESCRIPCION = :descripcion WHERE IDROL = :idRol',
            { idRol, descripcion: descripcion.trim() }
        );

        if (result.rowsAffected === 0) {
            return res.status(404).json({ error: `Rol con ID ${idRol} no encontrado` });
        }

        return res.status(200).json({
            message: 'Rol actualizado exitosamente',
            role: { IDROL: idRol, DESCRIPCION: descripcion.trim() }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * DELETE /api/admin/rbac/roles/:id
 * Elimina un rol y sus permisos asignados
 */
async function deleteRole(req, res, next) {
    let conn;
    try {
        const idRol = parseInt(req.params.id, 10);
        if (isNaN(idRol)) {
            return res.status(400).json({ error: 'ID de rol inválido' });
        }

        conn = await getConnection();

        // 1. Eliminar asignaciones de menú
        await conn.execute('DELETE FROM US_SUELDO.SG_ROLES_MENU WHERE IDROL = :idRol', { idRol });

        // 2. Eliminar el rol
        const result = await conn.execute('DELETE FROM US_SUELDO.SG_ROLES WHERE IDROL = :idRol', { idRol });

        if (result.rowsAffected === 0) {
            await conn.rollback();
            return res.status(404).json({ error: `Rol con ID ${idRol} no encontrado` });
        }

        await conn.commit();
        return res.status(200).json({ message: `Rol ${idRol} eliminado correctamente` });
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (_) {}
        }
        next(err);
    } finally {
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
    }
}

/**
 * POST /api/admin/rbac/menus
 * Crea una nueva ruta / ítem de menú
 */
async function createMenu(req, res, next) {
    try {
        const { descripcion, path } = req.body;
        let idMenu = req.body.idMenu !== undefined ? parseInt(req.body.idMenu, 10) : null;

        if (!descripcion || !descripcion.trim() || !path || !path.trim()) {
            return res.status(400).json({ error: 'Descripción y Path son obligatorios' });
        }

        if (idMenu === null || isNaN(idMenu)) {
            const nextRes = await simpleExecute('SELECT COALESCE(MAX(IDMENU), 0) + 1 AS NEXTID FROM US_SUELDO.SG_MENU');
            idMenu = nextRes.rows[0].NEXTID;
        }

        const cleanPath = path.trim().startsWith('/') ? path.trim() : `/${path.trim()}`;

        await simpleExecute(
            'INSERT INTO US_SUELDO.SG_MENU (IDMENU, DESCRIPCION, PATH) VALUES (:idMenu, :descripcion, :path)',
            { idMenu, descripcion: descripcion.trim(), path: cleanPath }
        );

        return res.status(201).json({
            message: 'Ruta de menú creada exitosamente',
            menu: { IDMENU: idMenu, DESCRIPCION: descripcion.trim(), PATH: cleanPath }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * PUT /api/admin/rbac/menus/:id
 * Actualiza una ruta / ítem de menú
 */
async function updateMenu(req, res, next) {
    try {
        const idMenu = parseInt(req.params.id, 10);
        const { descripcion, path } = req.body;

        if (isNaN(idMenu)) {
            return res.status(400).json({ error: 'ID de menú inválido' });
        }
        if (!descripcion || !descripcion.trim() || !path || !path.trim()) {
            return res.status(400).json({ error: 'Descripción y Path son obligatorios' });
        }

        const cleanPath = path.trim().startsWith('/') ? path.trim() : `/${path.trim()}`;

        const result = await simpleExecute(
            'UPDATE US_SUELDO.SG_MENU SET DESCRIPCION = :descripcion, PATH = :path WHERE IDMENU = :idMenu',
            { idMenu, descripcion: descripcion.trim(), path: cleanPath }
        );

        if (result.rowsAffected === 0) {
            return res.status(404).json({ error: `Menú con ID ${idMenu} no encontrado` });
        }

        return res.status(200).json({
            message: 'Ruta de menú actualizada exitosamente',
            menu: { IDMENU: idMenu, DESCRIPCION: descripcion.trim(), PATH: cleanPath }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * DELETE /api/admin/rbac/menus/:id
 * Elimina una ruta de menú y sus asignaciones
 */
async function deleteMenu(req, res, next) {
    let conn;
    try {
        const idMenu = parseInt(req.params.id, 10);
        if (isNaN(idMenu)) {
            return res.status(400).json({ error: 'ID de menú inválido' });
        }

        conn = await getConnection();

        // 1. Eliminar de roles_menu
        await conn.execute('DELETE FROM US_SUELDO.SG_ROLES_MENU WHERE IDMENU = :idMenu', { idMenu });

        // 2. Eliminar de menu
        const result = await conn.execute('DELETE FROM US_SUELDO.SG_MENU WHERE IDMENU = :idMenu', { idMenu });

        if (result.rowsAffected === 0) {
            await conn.rollback();
            return res.status(404).json({ error: `Menú con ID ${idMenu} no encontrado` });
        }

        await conn.commit();
        return res.status(200).json({ message: `Menú ${idMenu} eliminado correctamente` });
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (_) {}
        }
        next(err);
    } finally {
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
    }
}

/**
 * POST /api/admin/rbac/permissions
 * Asigna los menús activos a un rol específico
 * Body: { idRol: number, menuIds: number[] }
 */
async function savePermissions(req, res, next) {
    let conn;
    try {
        const idRol = parseInt(req.body.idRol, 10);
        const menuIds = Array.isArray(req.body.menuIds)
            ? [...new Set(req.body.menuIds.map(m => parseInt(m, 10)).filter(m => !isNaN(m)))]
            : [];

        if (isNaN(idRol)) {
            return res.status(400).json({ error: 'ID de rol inválido' });
        }

        conn = await getConnection();

        // 1. Purgar permisos previos del rol
        await conn.execute('DELETE FROM US_SUELDO.SG_ROLES_MENU WHERE IDROL = :idRol', { idRol });

        // 2. Insertar los nuevos permisos
        for (const idMenu of menuIds) {
            await conn.execute(
                'INSERT INTO US_SUELDO.SG_ROLES_MENU (IDROL, IDMENU) VALUES (:idRol, :idMenu)',
                { idRol, idMenu }
            );
        }

        await conn.commit();

        return res.status(200).json({
            message: `Permisos actualizados para el rol ${idRol}`,
            idRol,
            totalAssigned: menuIds.length
        });
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (_) {}
        }
        next(err);
    } finally {
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
    }
}

/**
 * PUT /api/admin/rbac/users/:id/role
 * Actualiza el rol asignado a un usuario
 * Body: { rol: number }
 */
async function updateUserRole(req, res, next) {
    try {
        const idUs = parseInt(req.params.id, 10);
        const rol = parseInt(req.body.rol, 10);

        if (isNaN(idUs) || isNaN(rol)) {
            return res.status(400).json({ error: 'ID de usuario o rol inválido' });
        }

        const result = await simpleExecute(
            'UPDATE US_SUELDO.SG_USUARIO SET ROL = :rol WHERE IDUS = :idUs',
            { rol, idUs }
        );

        if (result.rowsAffected === 0) {
            return res.status(404).json({ error: `Usuario con ID ${idUs} no encontrado` });
        }

        return res.status(200).json({
            message: 'Rol de usuario actualizado exitosamente',
            userId: idUs,
            rol
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getRbacData,
    createRole,
    updateRole,
    deleteRole,
    createMenu,
    updateMenu,
    deleteMenu,
    savePermissions,
    updateUserRole
};
