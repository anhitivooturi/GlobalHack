create table if not exists demo_profiles (
  id text primary key,
  name text not null,
  phone text,
  email text,
  market text,
  team_name text,
  brokerage text,
  role text,
  avatar_initials text
);

create table if not exists demo_tasks (
  id text primary key,
  agent_profile_id text not null references demo_profiles(id) on delete cascade,
  title text not null,
  transaction_name text not null,
  due_date date not null,
  overdue boolean not null default false,
  type text not null
);

create table if not exists demo_leads (
  id text primary key,
  agent_profile_id text not null references demo_profiles(id) on delete cascade,
  name text not null,
  score integer not null,
  last_action text not null,
  email_opened boolean not null default false,
  phone text,
  address text,
  buyer_preferences text
);

create table if not exists demo_profile_contexts (
  agent_profile_id text primary key references demo_profiles(id) on delete cascade,
  current_lat double precision not null,
  current_lng double precision not null,
  current_address text,
  updated_at timestamptz not null default now()
);

create table if not exists demo_sender_profile_routes (
  sender_phone text primary key,
  agent_profile_id text not null references demo_profiles(id) on delete cascade,
  updated_at timestamptz not null default now()
);

create table if not exists demo_mls_listings (
  id text primary key,
  address text not null,
  price bigint not null,
  beds numeric(4,1),
  baths numeric(4,1),
  sqft integer,
  days_on_market integer,
  lat double precision not null,
  lng double precision not null,
  type text not null default 'active',
  agent_name text
);

delete from demo_mls_listings;
delete from demo_sender_profile_routes;
delete from demo_profile_contexts;
delete from demo_leads;
delete from demo_tasks;
delete from demo_profiles;

insert into demo_profiles (id, name, phone, email, market, team_name, brokerage, role, avatar_initials) values
  ('agent-james-rivera', 'James Rivera', '+1 (512) 555-0192', 'james.rivera@loftydemo.com', 'Central Austin', 'Lofty Austin Premier', 'Lofty Realty Group', 'Senior Buyer Agent', 'JR'),
  ('agent-maya-patel', 'Maya Patel', '+1 (512) 555-0126', 'maya.patel@loftydemo.com', 'Westlake + Tarrytown', 'Lofty Austin Premier', 'Lofty Realty Group', 'Listing Specialist', 'MP'),
  ('agent-lauren-kim', 'Lauren Kim', '+1 (512) 555-0144', 'lauren.kim@loftydemo.com', 'South Austin', 'Lofty Austin Premier', 'Lofty Realty Group', 'Showing Agent', 'LK');

insert into demo_tasks (id, agent_profile_id, title, transaction_name, due_date, overdue, type) values
  ('TASK-2001', 'agent-james-rivera', 'Call lender for updated pre-approval', 'Smith Transaction', '2026-04-15', true, 'call'),
  ('TASK-2002', 'agent-james-rivera', 'Email inspection amendment for signatures', 'Smith Transaction', '2026-04-16', true, 'email'),
  ('TASK-2003', 'agent-james-rivera', 'Upload HOA resale certificate', 'Garcia Transaction', '2026-04-20', false, 'document'),
  ('TASK-2004', 'agent-james-rivera', 'Send showing recap to sellers', 'Westlake Listing', '2026-04-19', false, 'email'),
  ('TASK-2005', 'agent-maya-patel', 'Review staging photos before MLS go-live', 'Windsor Listing', '2026-04-19', false, 'document'),
  ('TASK-2006', 'agent-maya-patel', 'Call seller about revised pricing strategy', 'Westlake Modern', '2026-04-18', true, 'call'),
  ('TASK-2007', 'agent-lauren-kim', 'Send post-showing notes to investor lead', 'Holly Street Tour', '2026-04-18', true, 'email'),
  ('TASK-2008', 'agent-lauren-kim', 'Upload signed buyer representation agreement', 'Mueller Buyer', '2026-04-20', false, 'document');

insert into demo_leads (id, agent_profile_id, name, score, last_action, email_opened, phone, address, buyer_preferences) values
  ('LEAD-3001', 'agent-james-rivera', 'Marcus Allen', 96, 'Opened the new listing email 18 minutes ago and clicked the photo gallery', true, '+15125550111', 'Currently renting near Mueller, Austin, TX', '3 bed modern home in Central Austin under $950k with a home office'),
  ('LEAD-3002', 'agent-james-rivera', 'Priya Shah', 82, 'Replied to open house invite yesterday', false, '+15125550112', 'Bee Cave, TX', '4 bed home in Eanes ISD with a pool'),
  ('LEAD-3003', 'agent-maya-patel', 'Noah Bennett', 74, 'Requested neighborhood comps last week', false, '+15125550113', 'South Lamar, Austin, TX', 'Condo near downtown under $700k'),
  ('LEAD-3004', 'agent-lauren-kim', 'Elena Torres', 88, 'Saved two listings in CRM this morning', true, '+15125550114', 'Round Rock, TX', 'Single-story home with large yard in North Austin'),
  ('LEAD-3005', 'agent-maya-patel', 'Sofia Ramirez', 91, 'Opened luxury pricing update and clicked the floor plan twice', true, '+15125550115', 'West Lake Hills, TX', 'Architectural 4 bed with skyline views under $2.8M'),
  ('LEAD-3006', 'agent-lauren-kim', 'Tyler Greene', 79, 'Requested South Austin pocket listings this afternoon', false, '+15125550116', 'Bouldin Creek, Austin, TX', '3 bed home walkable to South Congress under $1.1M');

insert into demo_mls_listings (id, address, price, beds, baths, sqft, days_on_market, lat, lng, type, agent_name) values
  ('MLS-1001', '2804 Windsor Rd, Austin, TX 78703', 1850000, 4, 3.5, 3120, 12, 30.2905, -97.7756, 'active', 'James Rivera'),
  ('MLS-1002', '1501 Forest Trl, Austin, TX 78703', 2295000, 5, 4.5, 4025, 7, 30.2926, -97.7732, 'pocket', 'Maya Patel'),
  ('MLS-1003', '2413 Thornton Rd, Austin, TX 78704', 925000, 3, 2, 1884, 18, 30.2449, -97.7731, 'active', 'James Rivera'),
  ('MLS-1004', '1708 Newning Ave, Austin, TX 78704', 1249000, 4, 3, 2460, 5, 30.2464, -97.7514, 'pocket', 'Lauren Kim'),
  ('MLS-1005', '908 W 22nd St, Austin, TX 78705', 1395000, 4, 3, 2715, 29, 30.2852, -97.7478, 'active', 'James Rivera'),
  ('MLS-1006', '4705 Shoal Creek Blvd, Austin, TX 78756', 815000, 3, 2.5, 2010, 14, 30.3175, -97.7428, 'active', 'Carmen Soto'),
  ('MLS-1007', '5608 Avenue F, Austin, TX 78751', 735000, 3, 2, 1678, 9, 30.3171, -97.7167, 'pocket', 'Ethan Brooks'),
  ('MLS-1008', '901 West Lynn St, Austin, TX 78703', 1590000, 4, 3.5, 2980, 21, 30.2762, -97.7609, 'active', 'James Rivera'),
  ('MLS-1009', '3404 Bonnie Rd, Austin, TX 78703', 2745000, 5, 4.5, 4385, 3, 30.3054, -97.7842, 'active', 'Maya Patel'),
  ('MLS-1010', '1803 Holly St, Austin, TX 78702', 689000, 2, 2, 1430, 16, 30.2572, -97.7246, 'pocket', 'Lauren Kim'),
  ('MLS-2001', '21 E 6th St, Tempe, AZ 85281', 642000, 3, 2.5, 1840, 11, 33.4244, -111.9398, 'active', 'Maya Patel'),
  ('MLS-2002', '615 S Roosevelt St, Tempe, AZ 85281', 719000, 4, 3, 2210, 6, 33.4232, -111.9311, 'pocket', 'James Rivera'),
  ('MLS-2003', '1225 E Orange St, Tempe, AZ 85281', 598000, 3, 2, 1715, 15, 33.4189, -111.9166, 'active', 'Lauren Kim'),
  ('MLS-2004', '801 E Lemon St, Tempe, AZ 85281', 534000, 2, 2.5, 1490, 4, 33.4148, -111.9246, 'pocket', 'Maya Patel'),
  ('MLS-2005', '212 W 5th St, Tempe, AZ 85281', 676000, 3, 2.5, 1930, 8, 33.4226, -111.9424, 'active', 'James Rivera'),
  ('MLS-2101', '7137 E Rancho Vista Dr, Scottsdale, AZ 85251', 885000, 2, 2.5, 1765, 10, 33.4928, -111.9274, 'active', 'Maya Patel'),
  ('MLS-2102', '4422 N 75th St, Scottsdale, AZ 85251', 1125000, 3, 3, 2288, 5, 33.4971, -111.9202, 'pocket', 'Lauren Kim'),
  ('MLS-2103', '6811 E Main St, Scottsdale, AZ 85251', 794000, 2, 2, 1580, 17, 33.4936, -111.9355, 'active', 'James Rivera'),
  ('MLS-2201', '4310 E Indian School Rd, Phoenix, AZ 85018', 1295000, 4, 3, 2660, 7, 33.4958, -111.9881, 'active', 'Maya Patel'),
  ('MLS-2202', '3838 N 43rd Pl, Phoenix, AZ 85018', 1460000, 4, 3.5, 3015, 12, 33.4924, -111.9897, 'pocket', 'Lauren Kim'),
  ('MLS-2203', '4750 N 34th St, Phoenix, AZ 85018', 972000, 3, 2, 2095, 18, 33.5063, -112.0095, 'active', 'James Rivera');
