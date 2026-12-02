-- 057_modo_chef_catalog.sql
-- Catálogo dinámico de productos/ingredientes, bases y precios de Modo Chef administrable desde Admin App.

CREATE TABLE IF NOT EXISTS pedidos_app_chef_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    welcome_title VARCHAR(140) NOT NULL DEFAULT '¡Bienvenido al Modo Chef!',
    welcome_message VARCHAR(400) NOT NULL DEFAULT 'Hoy tú mandas en la cocina de DISTRIC HOUSE. Elige qué deseas preparar para el día de hoy, ponle nombre a tu creación y ármala a tu gusto.',
    enable_burger BOOLEAN NOT NULL DEFAULT TRUE,
    enable_hotdog BOOLEAN NOT NULL DEFAULT TRUE,
    enable_salchipapa BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO pedidos_app_chef_config (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS pedidos_app_chef_items (
    id VARCHAR(80) PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    subtitle VARCHAR(240) NOT NULL DEFAULT '',
    group_id VARCHAR(32) NOT NULL CHECK (group_id IN ('base', 'protein', 'cheese', 'topping', 'sauce')),
    price INTEGER NOT NULL DEFAULT 0 CHECK (price >= 0),
    max_qty INTEGER NOT NULL DEFAULT 3 CHECK (max_qty >= 1 AND max_qty <= 10),
    product_types TEXT[] NOT NULL DEFAULT ARRAY['burger', 'hotdog', 'salchipapa'],
    icon_key VARCHAR(64) NOT NULL DEFAULT 'beef_patty',
    image_url TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chef_items_group_sort ON pedidos_app_chef_items(group_id, sort_order ASC, name ASC);

INSERT INTO pedidos_app_chef_items (id, name, subtitle, group_id, price, max_qty, product_types, icon_key, sort_order)
VALUES
    -- 1. Bases
    ('base_brioche', 'Pan Brioche Dorado', 'Suave, mantequilloso y tostado a la plancha', 'base', 4500, 1, ARRAY['burger'], 'bun_burger', 10),
    ('base_papa', 'Pan Artesanal de Papa', 'Esponjoso con semillas de ajonjolí tostado', 'base', 4500, 1, ARRAY['burger'], 'bun_burger', 20),
    ('base_plato', 'Base al Plato (Keto / Fit)', 'Cama de lechugas frescas y tomate sin carbohidratos', 'base', 4000, 1, ARRAY['burger'], 'veggies', 30),
    ('base_perro', 'Pan Perro Extra Suave', 'Pan artesanal largo esponjoso al vapor', 'base', 4000, 1, ARRAY['hotdog'], 'bun_hotdog', 40),
    ('base_perro_brioche', 'Pan Perro Brioche Dorado', 'Pan brioche suave dorado con mantequilla', 'base', 4800, 1, ARRAY['hotdog'], 'bun_hotdog', 50),
    ('base_papas_francesa', 'Cama de Papas a la Francesa', 'Porción generosa de papas crujientes recién salidas', 'base', 6500, 1, ARRAY['salchipapa'], 'fries_base', 60),
    ('base_papas_mixta', 'Base Mixta Francesa + Criolla', 'Combinación dorada de papa francesa y papa criolla', 'base', 7500, 1, ARRAY['salchipapa'], 'fries_base', 70),

    -- 2. Proteínas
    ('prot_res_120', 'Carne Artesanal 120g', '100% res seleccionada asada al fuego', 'protein', 7000, 4, ARRAY['burger', 'salchipapa'], 'beef_patty', 110),
    ('prot_angus_150', 'Carne Angus Premium 150g', 'Corte grueso jugoso con sello Distric House', 'protein', 9500, 3, ARRAY['burger'], 'beef_patty', 120),
    ('prot_pollo_crispy', 'Filete de Pollo Crispy', 'Pechuga empanizada extra crujiente', 'protein', 7500, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'chicken_crispy', 130),
    ('prot_salchicha', 'Salchicha Americana Premium', 'Ahumada a la plancha con toque dorado', 'protein', 6000, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'sausage_chorizo', 140),
    ('prot_chorizo', 'Chorizo Artesanal', 'Chorizo santarrosano asado a la parrilla', 'protein', 6500, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'sausage_chorizo', 150),

    -- 3. Quesos
    ('cheese_cheddar', 'Queso Cheddar Fundido', 'Cremoso y de sabor intenso', 'cheese', 3000, 4, ARRAY['burger', 'hotdog', 'salchipapa'], 'cheese', 210),
    ('cheese_mozzarella', 'Queso Mozzarella Doble Crema', 'Suave y elástico, derretido al vapor', 'cheese', 3000, 4, ARRAY['burger', 'hotdog', 'salchipapa'], 'cheese', 220),
    ('cheese_costeno', 'Queso Costeño Asado', 'Lonja gruesa dorada a la plancha', 'cheese', 4000, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'cheese', 230),

    -- 4. Complementos
    ('top_tocineta', 'Tocineta Ahumada Crocante', 'Tiras de tocino doradas a la perfección', 'topping', 4000, 4, ARRAY['burger', 'hotdog', 'salchipapa'], 'bacon', 310),
    ('top_cebolla_caram', 'Cebolla Caramelizada', 'Cocinada lentamente en reducción dulce', 'topping', 2500, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'veggies', 320),
    ('top_vegetales', 'Lechuga Crespa y Tomate', 'Vegetales frescos recién cortados', 'topping', 2000, 2, ARRAY['burger'], 'veggies', 330),
    ('top_pepinillos', 'Pepinillos Agridulces', 'Rodajas crujientes con toque clásico', 'topping', 2500, 3, ARRAY['burger', 'hotdog'], 'veggies', 340),
    ('top_huevo', 'Huevo Frito a la Plancha', 'Con yema suave o bien cocida', 'topping', 3000, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'egg_corn', 350),
    ('top_maicitos', 'Maicitos Tiernos', 'Granos de maíz dulce salteados', 'topping', 3000, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'egg_corn', 360),
    ('top_papas_angel', 'Papas Cabello de Ángel', 'Toque extra crujiente colombiano', 'topping', 2000, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'egg_corn', 370),
    ('top_jalapenos', 'Jalapeños Picantes', 'Para los amantes del picante intenso', 'topping', 2500, 3, ARRAY['burger', 'hotdog', 'salchipapa'], 'veggies', 380),

    -- 5. Salsas
    ('sauce_lena', 'Salsa Distric Leña', 'Nuestra receta insignia con toque ahumado', 'sauce', 1500, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'sauces', 410),
    ('sauce_casa', 'Salsa Especial de la Casa', 'Cremosa con especias secretas', 'sauce', 1000, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'sauces', 420),
    ('sauce_cheddar_liq', 'Salsa de Queso Cheddar', 'Baño líquido de queso cheddar caliente', 'sauce', 3000, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'sauces', 430),
    ('sauce_bbq', 'Salsa BBQ Artesanal', 'Dulce y ahumada al estilo americano', 'sauce', 1500, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'sauces', 440),
    ('sauce_pina', 'Salsa Dulce de Piña', 'Con trocitos de piña caramelizada', 'sauce', 1500, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'sauces', 450),
    ('sauce_ajo', 'Mayonesa de Ajo Rostizado', 'Suave emulsión con toque de ajo y perejil', 'sauce', 1500, 2, ARRAY['burger', 'hotdog', 'salchipapa'], 'sauces', 460)
ON CONFLICT (id) DO NOTHING;
