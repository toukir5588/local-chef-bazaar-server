require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const admin = require("firebase-admin");
const port = process.env.PORT || 3000;
const decoded = Buffer.from(process.env.FB_SERVICE_KEY, "base64").toString(
  "utf-8"
);
const serviceAccount = JSON.parse(decoded);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const app = express();
// middleware
app.use(
  cors({
    origin: [process.env.CLIENT_DOMAIN],
    credentials: true,
    optionSuccessStatus: 200,
  })
);
app.use(express.json());

// jwt middlewares
const verifyJWT = async (req, res, next) => {
  const token = req?.headers?.authorization?.split(" ")[1];
  console.log(token);
  if (!token) return res.status(401).send({ message: "Unauthorized Access!" });
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.tokenEmail = decoded.email;
    console.log(decoded);
    next();
  } catch (err) {
    console.log(err);
    return res.status(401).send({ message: "Unauthorized Access!", err });
  }
};

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});
async function run() {
  try {
    const db = client.db("local-chef-bazaar-DB");
    const mealsCollection = db.collection("meals");
    const ordersCollection = db.collection("orders");
    const usersCollection = db.collection("users");
    const favoritesCollection = db.collection("favorites");
    const reviewsCollection = db.collection("reviews");
    const chefRequestsCollection = db.collection("chefRequests");

    // role middlewares
    const verifyADMIN = async (req, res, next) => {
      const email = req.tokenEmail;
      const user = await usersCollection.findOne({ email });
      if (user?.role !== "admin")
        return res
          .status(403)
          .send({ message: "Admin only Actions!", role: user?.role });

      next();
    };
    const verifyCHEF = async (req, res, next) => {
      const email = req.tokenEmail;
      const user = await usersCollection.findOne({ email });
      if (user?.role !== "chef")
        return res
          .status(403)
          .send({ message: "chef only Actions!", role: user?.role });

      next();
    };

    // Save a meal data in db
    app.post("/meals", verifyJWT, verifyCHEF, async (req, res) => {
      const mealData = req.body;
      console.log(mealData);
      const result = await mealsCollection.insertOne(mealData);
      res.send(result);
    });



    // get latest meals from db
    app.get("/latest-meals", async (req, res) => {
      const cursor = mealsCollection.find().sort({ createdAt: -1 }).limit(6);

      const result = await cursor.toArray();
      res.send(result);
    });
    // get all meals from db
    app.get("/meals", async (req, res) => {
      const result = await mealsCollection.find().toArray();
      res.send(result);
    });
    app.get("/reviews", async (req, res) => {
      const result = await reviewsCollection.find().toArray();
      res.send(result);
    });

    // get all meals from db
    app.get("/meal/:id", async (req, res) => {
      const id = req.params.id;
      const result = await mealsCollection.findOne({ _id: new ObjectId(id) });
      res.send(result);
    });

    // Payment endpoints
    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      console.log(paymentInfo);
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: paymentInfo?.name,
                description: paymentInfo?.description,
                images: [paymentInfo.foodImage],
              },
              unit_amount: paymentInfo?.price * 100,
            },
            quantity: paymentInfo?.quantity,
          },
        ],
        customer_email: paymentInfo?.customer?.email,
        mode: "payment",
        metadata: {
          mealId: paymentInfo?.mealId,
          customer: paymentInfo?.customer.email,
          quantity: paymentInfo?.quantity,

          receiverRegion: paymentInfo?.customer?.deliveryData.receiverRegion,
          receiverDistrict:
            paymentInfo?.customer?.deliveryData.receiverDistrict,
          receiverCoveredArea:
            paymentInfo?.customer?.deliveryData.receiverCoveredArea,
          receiverAddress: paymentInfo?.customer?.deliveryData.receiverAddress,
        },
        success_url: `${process.env.CLIENT_DOMAIN}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.CLIENT_DOMAIN}/meal/${paymentInfo?.mealId}`,
      });
      res.send({ url: session.url });
    });

    app.post("/payment-success", async (req, res) => {
      const { sessionId } = req.body;
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const meal = await mealsCollection.findOne({
        _id: new ObjectId(session.metadata.mealId),
      });
      const order = await ordersCollection.findOne({
        transactionId: session.payment_intent,
      });

      if (session.status === "complete" && meal && !order) {
        // save order data in db
        const orderInfo = {
          mealId: session.metadata.mealId,
          transactionId: session.payment_intent,
          customer: session.metadata.customer,
          quantity: session.metadata.quantity,
          addressData: {
            receiverRegion: session.metadata.receiverRegion,
            receiverDistrict: session.metadata.receiverDistrict,
            receiverCoveredArea: session.metadata.receiverCoveredArea,
            receiverAddress: session.metadata.receiverAddress,
          },

          status: "pending",
          chefId: meal.chefId,
          mealName: meal.foodName,
          chefEmail: meal.userEmail || meal.chefEmail,
          category: meal.category,
          price: session.amount_total / 100,
          image: meal?.foodImage,
        };
        const result = await ordersCollection.insertOne(orderInfo);
        // update meal quantity
        await mealsCollection.updateOne(
          {
            _id: new ObjectId(session.metadata.mealId),
          },
          { $inc: { quantity: -1 } }
        );

        return res.send({
          transactionId: session.payment_intent,
          orderId: result.insertedId,
        });
      }

      res.send({
        transactionId: session.payment_intent,
        orderId: order._id,
      });
    });

    // get all orders for a customer by email
    app.get("/my-orders", verifyJWT, async (req, res) => {
      const result = await ordersCollection
        .find({ customer: req.tokenEmail })
        .toArray();
      res.send(result);
    });

    app.delete("/delete-meal/:id", async (req, res) => {
      const id = req.params.id;
      const result = await ordersCollection.deleteOne({
        _id: new ObjectId(id),
      });
      res.send(result);
    });

    // --- Favorites Collection Routes ---

// 1. Save a meal to favorites
// app.post("/favorites", verifyJWT, async (req, res) => {
//   const favoriteData = req.body;
//   // Check if already exists to prevent duplicates
//   const query = { mealId: favoriteData.mealId, userEmail: favoriteData.userEmail };
//   const alreadyExists = await favoritesCollection.findOne(query);
//   if (alreadyExists) return res.status(409).send({ message: "Already in favorites!" });

//   const result = await favoritesCollection.insertOne(favoriteData);
//   res.send(result);
// });

// // 2. Get all favorites for a specific user
// app.get("/favorites/:email", verifyJWT, async (req, res) => {
//   const email = req.params.email;
//   const result = await favoritesCollection.find({ userEmail: email }).toArray();
//   res.send(result);
// });

// // 3. Remove a meal from favorites
// app.delete("/favorite/:id", verifyJWT, async (req, res) => {
//   const id = req.params.id;
//   const result = await favoritesCollection.deleteOne({ _id: new ObjectId(id) });
//   res.send(result);
// });

// // --- Reviews Collection Routes ---

// // 4. Save a new review
// app.post("/reviews", verifyJWT, async (req, res) => {
//   const review = req.body;
//   const result = await reviewsCollection.insertOne(review);
//   res.send(result);
// });

// // 5. Get all reviews 
// app.get("/all-reviews", async (req, res) => {
//   const  result = await reviewsCollection.find().toArray();
//   res.send(result);
// });
// // 5. Get reviews by user email
// app.get("/my-reviews/:email", verifyJWT, async (req, res) => {
//   const email = req.params.email;
//   const result = await reviewsCollection.find({ userEmail: email }).toArray();
//   res.send(result);
// });

// // 6. Update a review
// app.patch("/review/:id", verifyJWT, async (req, res) => {
//   const id = req.params.id;
//   const { rating, comment } = req.body;
//   const filter = { _id: new ObjectId(id) };
//   const updateDoc = { $set: { rating, comment } };
//   const result = await reviewsCollection.updateOne(filter, updateDoc);
//   res.send(result);
// });

// // 7. Delete a review
// app.delete("/review/:id", verifyJWT, async (req, res) => {
//   const id = req.params.id;
//   const result = await reviewsCollection.deleteOne({ _id: new ObjectId(id) });
//   res.send(result);
// });


// --- Favorites Collection Routes ---
app.post("/favorites", verifyJWT, async (req, res) => {
  const favoriteData = req.body;
  const query = { mealId: favoriteData.mealId, userEmail: favoriteData.userEmail };
  const alreadyExists = await favoritesCollection.findOne(query);
  if (alreadyExists) return res.status(409).send({ message: "Already in favorites!" });
  const result = await favoritesCollection.insertOne(favoriteData);
  res.send(result);
});

app.get("/favorites/:email", verifyJWT, async (req, res) => {
  const email = req.params.email;
  const result = await favoritesCollection.find({ userEmail: email }).toArray();
  res.send(result);
});

app.delete("/favorite/:id", verifyJWT, async (req, res) => {
  const id = req.params.id;
  const result = await favoritesCollection.deleteOne({ _id: new ObjectId(id) });
  res.send(result);
});

// --- Reviews Collection Routes ---
app.post("/reviews", verifyJWT, async (req, res) => {
  const review = req.body;
  const result = await reviewsCollection.insertOne(review);
  res.send(result);
});

app.get("/all-reviews", async (req, res) => {
  const result = await reviewsCollection.find().toArray();
  res.send(result);
});


    // get all orders for a chef by email
    app.get(
      "/manage-orders/:email",
      verifyJWT,
      verifyCHEF,
      async (req, res) => {
        const email = req.params.email;
        const decodedEmail = req.tokenEmail;
        if (email !== decodedEmail) {
          return res.status(403).send({ message: "Forbidden Access" });
        }

        const query = { chefEmail: email };

        const result = await ordersCollection.find(query).toArray();
        res.send(result);
      }
    );

    // update order status 
app.patch("/update-status/:id", verifyJWT, verifyCHEF, async (req, res) => {
  const id = req.params.id;
  const { status } = req.body;
  
  const query = { _id: new ObjectId(id) };
  const updateDoc = { $set: { status } };
  
  const result = await ordersCollection.updateOne(query, updateDoc);
  res.send(result);
});

    // get all meals for a chef by email
    app.get("/my-inventory/:email", verifyJWT, verifyCHEF, async (req, res) => {
      const email = req.params.email;

      const result = await mealsCollection
        .find({ "chef.email": email })
        .toArray();
      res.send(result);
    });

    // save or update a user in db
    app.post("/user", async (req, res) => {
      const userData = req.body;
      userData.created_at = new Date().toISOString();
      userData.last_loggedIn = new Date().toISOString();
      userData.role = "customer";

      const query = {
        email: userData.email,
      };

      const alreadyExists = await usersCollection.findOne(query);
      console.log("User Already Exists---> ", !!alreadyExists);

      if (alreadyExists) {
        console.log("Updating user info......");
        const result = await usersCollection.updateOne(query, {
          $set: {
            last_loggedIn: new Date().toISOString(),
          },
        });
        return res.send(result);
      }

      console.log("Saving new user info......");
      const result = await usersCollection.insertOne(userData);
      res.send(result);
    });

    // Get specific user by email to retrieve chefId and role
    app.get("/users/:email", verifyJWT, async (req, res) => {
      const email = req.params.email;
      const query = { email: email };
      const result = await usersCollection.findOne(query);
      res.send(result);
    });

    // get a user's role
    app.get("/user/role", verifyJWT, async (req, res) => {
      const result = await usersCollection.findOne({ email: req.tokenEmail });
      res.send({
        role: result?.role,
        chefId: result?.chefId || null,
      });
    });

    // save become-chef request
    // app.post("/become-chef", verifyJWT, async (req, res) => {
    //   const email = req.tokenEmail;
    //   const alreadyExists = await chefRequestsCollection.findOne({ email });
    //   if (alreadyExists)
    //     return res
    //       .status(409)
    //       .send({ message: "Already requested, wait koro." });

    //   const result = await chefRequestsCollection.insertOne({ email });
    //   res.send(result);
    // });
    // save become-chef request
    app.post("/become-chef", verifyJWT, async (req, res) => {
      const requestData = req.body;
      const email = req.tokenEmail;

      const alreadyExists = await chefRequestsCollection.findOne({
        userEmail: email,
      });

      if (alreadyExists) {
        return res.status(409).send({
          message: "You have already sent a request. Please wait for approval.",
        });
      }

      const finalRequest = {
        userName: requestData.userName,
        userEmail: email,
        requestType: "chef",
        requestStatus: "pending",
        requestTime: new Date().toISOString(),
      };

      const result = await chefRequestsCollection.insertOne(finalRequest);
      res.send(result);
    });

    // Cancel or Reject a chef request
    app.delete(
      "/cancel-request/:email",
      verifyJWT,
      verifyADMIN,
      async (req, res) => {
        const email = req.params.email;
        const query = { userEmail: email };

        const result = await chefRequestsCollection.deleteOne(query);
        res.send(result);
      }
    );

    // get all chef requests for admin
    app.get("/chef-requests", verifyJWT, verifyADMIN, async (req, res) => {
      const result = await chefRequestsCollection.find().toArray();
      res.send(result);
    });

    // get all users for admin
    app.get("/users", verifyJWT, verifyADMIN, async (req, res) => {
      const adminEmail = req.tokenEmail;
      const result = await usersCollection
        .find({ email: { $ne: adminEmail } })
        .toArray();
      res.send(result);
    });

    // update a user's role
    app.patch("/update-role", verifyJWT, verifyADMIN, async (req, res) => {
      const { email, role } = req.body;

      // ১. চেক করুন ইউজারটির অলরেডি কোনো chefId আছে কি না
      const user = await usersCollection.findOne({ email });

      let updateDoc = { $set: { role } };

      // ২. যদি তাকে 'chef' বানানো হয় এবং তার আগে কোনো chefId না থাকে
      if (role === "chef" && !user.chefId) {
        //ei muhurte kotojon chef ache ta count kora hocche
        const chefCount = await usersCollection.countDocuments({
          chefId: { $exists: true },
        });

        // now assign a new chefId
        updateDoc.$set.chefId = chefCount + 1;
      }

      const result = await usersCollection.updateOne({ email }, updateDoc);
      res.send(result);
    });

    // Send a ping to confirm a successful connection
    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );
  } finally {
    // Ensures that the client will close when you finish/error
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Hello from Server..");
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
